// Shared request-hardening logic for the Groq proxy.
//
// The proxy holds GROQ_API_KEY, so an unauthenticated caller who reaches it is
// spending the project's Groq quota. These helpers bound that exposure:
//   - origin allow-list      -> stops other websites embedding the endpoint
//   - server-pinned model    -> caller cannot select a costlier model
//   - clamped sampling args  -> caller cannot request huge completions
//   - fail-closed limiter    -> denies when the caller cannot be identified

/** Origins permitted to call the proxy. Extend with ALLOWED_ORIGINS (comma-separated). */
const CANONICAL_ORIGINS = ['https://www.adptv.xyz', 'https://adptv.xyz'];

export const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  ...CANONICAL_ORIGINS,
  ...(process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
]);

/** Preview/dev deploys may also be called from generated hostnames and localhost. */
const IS_PRODUCTION =
  process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (IS_PRODUCTION) return false;
  return (
    /^https:\/\/[a-z0-9][a-z0-9-]*\.vercel\.app$/.test(origin) ||
    /^http:\/\/localhost:\d+$/.test(origin) ||
    /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
  );
}

/**
 * A browser sends Origin on any same-origin request whose method is not GET/HEAD,
 * and modern browsers also send Sec-Fetch-Site. A bare curl sends neither, so
 * requiring one of them blocks drive-by scripted abuse without affecting the app.
 */
export function isBrowserRequestFromAllowedSite(
  origin: string | undefined,
  secFetchSite: string | undefined,
): boolean {
  if (origin) return isAllowedOrigin(origin);
  return secFetchSite === 'same-origin';
}

// ---------------------------------------------------------------------------
// Request-shape limits
// ---------------------------------------------------------------------------

export const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';

/**
 * gpt-oss models reason before answering. Keep that short so it does not eat
 * the response budget, and leave the reasoning text out of the reply. Other
 * models reject these parameters, so they are only sent for gpt-oss.
 */
export function reasoningParams(model: string): Record<string, unknown> {
  return model.startsWith('openai/gpt-oss')
    ? { reasoning_effort: 'low', include_reasoning: false }
    : {};
}
export const MAX_MESSAGES = 50;
export const MAX_INPUT_CHARS = 24_000;
export const MAX_TOKENS_CAP = 2_500;
export const MAX_BODY_BYTES = 1024 * 1024;

const ROLES = new Set(['system', 'user', 'assistant']);

export type ChatMessage = { role: string; content: string };

/** Returns an error string, or null when the messages are acceptable. */
export function validateMessages(messages: unknown): string | null {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 'Invalid request format';
  }
  if (messages.length > MAX_MESSAGES) {
    return 'Too many messages';
  }
  let chars = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object') return 'Invalid message';
    const { role, content } = m as Partial<ChatMessage>;
    if (typeof role !== 'string' || !ROLES.has(role)) return 'Invalid message role';
    if (typeof content !== 'string') return 'Invalid message content';
    chars += content.length;
  }
  if (chars > MAX_INPUT_CHARS) return 'Input too large';
  return null;
}

/**
 * Clamp a client-supplied sampling value into range.
 * Uses ?? rather than || so that a legitimate 0 is not replaced by the default.
 */
export function clamp(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(hi, Math.max(lo, n));
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------
//
// There is no shared store, so counters live in one serverless instance and do
// not survive recycling. Two consequences shape this design:
//
//   1. A per-IP limit alone is near useless: an attacker rotating source
//      addresses gets RATE_LIMIT requests per address. So each instance also
//      holds a global budget across all callers.
//   2. Anything uncertain is denied rather than allowed. A caller we cannot
//      identify does not get a free pass into a shared bucket.
//
// The limit is therefore per-instance and approximate. Combined with the
// server-pinned model and the token cap, it bounds spend rather than
// guaranteeing a global rate.

/** Requests per window from a single caller. */
export const RATE_LIMIT = Number(process.env.RATE_LIMIT ?? 10);

/**
 * Requests per window this instance will serve in total, across every caller.
 * This is the control that actually bounds cost, because it does not depend on
 * the caller's address being stable or honest.
 */
export const INSTANCE_BUDGET = Number(process.env.INSTANCE_BUDGET ?? 60);

export const RATE_WINDOW_SECONDS = 60;

const WINDOW_MS = RATE_WINDOW_SECONDS * 1000;
const MAX_TRACKED_CALLERS = 5_000;

const callerHits = new Map<string, number[]>();
let instanceHits: number[] = [];

export type LimitResult = { ok: true } | { ok: false; reason: string; retryAfter: number };

const within = (times: number[], now: number) => times.filter((t) => now - t < WINDOW_MS);

/** Visible for tests: forget all counters. */
export function resetRateLimiter(): void {
  callerHits.clear();
  instanceHits = [];
}

/**
 * Decide whether to serve this request.
 *
 * `clientKey` is null when no caller address could be determined. On Vercel
 * x-forwarded-for is always present, so its absence means the request did not
 * arrive the way we expect -- denied, rather than grouped with other unknowns
 * where one bad actor would consume everyone else's allowance.
 */
export function checkRateLimit(clientKey: string | null): LimitResult {
  if (!clientKey) {
    return { ok: false, reason: 'Caller could not be identified', retryAfter: RATE_WINDOW_SECONDS };
  }

  const now = Date.now();

  instanceHits = within(instanceHits, now);
  if (instanceHits.length >= INSTANCE_BUDGET) {
    return { ok: false, reason: 'Service is busy', retryAfter: RATE_WINDOW_SECONDS };
  }

  const hits = within(callerHits.get(clientKey) ?? [], now);
  if (hits.length >= RATE_LIMIT) {
    callerHits.set(clientKey, hits);
    return { ok: false, reason: 'Rate limit exceeded', retryAfter: RATE_WINDOW_SECONDS };
  }

  // Only a request we are about to serve consumes budget.
  hits.push(now);
  callerHits.set(clientKey, hits);
  instanceHits.push(now);

  // Bound memory. Drop callers with nothing left in the window first; if the
  // map is still oversized, clear it -- forgetting counters is safe here
  // because the instance budget above still caps total spend.
  if (callerHits.size > MAX_TRACKED_CALLERS) {
    for (const [k, v] of callerHits) {
      if (within(v, now).length === 0) callerHits.delete(k);
    }
    if (callerHits.size > MAX_TRACKED_CALLERS) callerHits.clear();
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

/** Keep GROQ_API_KEY out of logs: SDK errors can embed request details. */
export function redact(text: string): string {
  const key = process.env.GROQ_API_KEY;
  let out = text;
  if (key && key.length >= 8) out = out.split(key).join('<redacted>');
  return out.replace(/\b(gsk_[A-Za-z0-9]{8,})\b/g, '<redacted>');
}
