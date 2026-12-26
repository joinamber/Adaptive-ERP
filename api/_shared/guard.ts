// Shared request-hardening logic for the Groq proxy.
//
// The proxy holds GROQ_API_KEY, so an unauthenticated caller who reaches it is
// spending the project's Groq quota. These helpers bound that exposure:
//   - origin allow-list      -> stops other websites embedding the endpoint
//   - server-pinned model    -> caller cannot select a costlier model
//   - clamped sampling args  -> caller cannot request huge completions
//   - durable rate limit     -> survives serverless instance recycling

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

export const MODEL = process.env.GROQ_MODEL || 'llama3-8b-8192';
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

export const RATE_LIMIT = Number(process.env.RATE_LIMIT ?? 10);
export const RATE_WINDOW_SECONDS = 60;

const KV_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

export const HAS_DURABLE_STORE = Boolean(KV_URL && KV_TOKEN);

/** Per-instance fallback. Only as good as the lifetime of one serverless instance. */
const memoryStore = new Map<string, number[]>();

function memoryRateLimited(key: string): boolean {
  const now = Date.now();
  const windowMs = RATE_WINDOW_SECONDS * 1000;
  const recent = (memoryStore.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= RATE_LIMIT) {
    memoryStore.set(key, recent);
    return true;
  }
  recent.push(now);
  memoryStore.set(key, recent);
  if (memoryStore.size > 10_000) memoryStore.clear(); // bound memory growth
  return false;
}

/**
 * True when the caller has exceeded the window.
 * Fails open if the store is unreachable: the model pin and token cap already
 * bound the cost of any single request, so a store outage degrades the limit
 * rather than taking the feature down.
 */
export async function isRateLimited(key: string): Promise<boolean> {
  if (!HAS_DURABLE_STORE) return memoryRateLimited(key);

  const redisKey = `groq-proxy:${key}`;
  try {
    const res = await fetch(`${KV_URL}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KV_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', redisKey],
        ['EXPIRE', redisKey, String(RATE_WINDOW_SECONDS), 'NX'],
      ]),
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return false;
    const out = (await res.json()) as Array<{ result?: unknown }>;
    const count = Number(out?.[0]?.result ?? 0);
    return count > RATE_LIMIT;
  } catch {
    return false;
  }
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
