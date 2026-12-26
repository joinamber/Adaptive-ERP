import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Groq } from 'groq-sdk';
import {
  HAS_DURABLE_STORE,
  MAX_BODY_BYTES,
  MAX_TOKENS_CAP,
  MODEL,
  clamp,
  isAllowedOrigin,
  isBrowserRequestFromAllowedSite,
  isRateLimited,
  redact,
  validateMessages,
} from './_shared/guard';

const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY,
});

function header(req: VercelRequest, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function setBaseHeaders(res: VercelResponse, origin: string | undefined) {
  // Echo only an allow-listed origin. A wildcard here would let any website on
  // the internet spend this project's Groq quota.
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store');
}

export const runtime = 'nodejs';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const origin = header(req, 'origin');
  const secFetchSite = header(req, 'sec-fetch-site');
  setBaseHeaders(res, origin);

  // Preflight is also the client's availability probe (llmService.initialize
  // treats a 200 as "AI enabled"), so it must answer 200 for allowed callers.
  if (req.method === 'OPTIONS') {
    if (!isBrowserRequestFromAllowedSite(origin, secFetchSite)) {
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!isBrowserRequestFromAllowedSite(origin, secFetchSite)) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  if (!process.env.GROQ_API_KEY) {
    console.error('Groq proxy: GROQ_API_KEY is not configured');
    return res.status(503).json({ error: 'Service temporarily unavailable' });
  }

  const contentLength = Number.parseInt(header(req, 'content-length') ?? '0', 10);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return res.status(413).json({ error: 'Request too large' });
  }

  // Trust only the leftmost hop Vercel itself appends; x-forwarded-for is
  // caller-controlled beyond that, so a chain must not widen the quota.
  const forwarded = (header(req, 'x-forwarded-for') ?? '').split(',')[0].trim();
  const clientKey = forwarded || header(req, 'x-real-ip') || 'unknown';

  if (await isRateLimited(clientKey)) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Rate limit exceeded' });
  }

  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { messages, temperature, max_tokens, top_p } = body;

    const invalid = validateMessages(messages);
    if (invalid) {
      return res.status(400).json({ error: invalid });
    }

    const completion = await groq.chat.completions.create({
      messages: messages as Parameters<typeof groq.chat.completions.create>[0]['messages'],
      // Model is pinned server-side: an attacker must not be able to upgrade
      // themselves onto a costlier model via the request body.
      model: MODEL,
      temperature: clamp(temperature, 0, 1, 0.7),
      max_tokens: Math.round(clamp(max_tokens, 1, MAX_TOKENS_CAP, MAX_TOKENS_CAP)),
      top_p: clamp(top_p, 0, 1, 0.9),
    });

    return res.status(200).json({
      content: completion.choices[0]?.message?.content || '',
      usage: completion.usage,
    });
  } catch (error) {
    console.error('Groq API Error:', redact(String((error as Error)?.message ?? error)));
    const isProduction = process.env.NODE_ENV === 'production';
    return res.status(502).json({
      error: 'Service temporarily unavailable',
      ...(isProduction
        ? {}
        : { details: redact(String((error as Error)?.message ?? error)) }),
    });
  }
}

if (!HAS_DURABLE_STORE) {
  console.warn(
    'Groq proxy: no UPSTASH_REDIS_REST_URL/KV_REST_API_URL configured — ' +
      'rate limiting is per-instance only and will not hold across serverless instances.',
  );
}
