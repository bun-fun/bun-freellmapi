// Per-IP fixed-window rate limiter for the public /v1 proxy (#35, item #6).
//
// The /v1 surface authenticates with the unified API key but has no password
// login like the dashboard does, so without this an attacker who can reach the
// server could brute-force the key or flood upstream providers. This caps how
// many requests a single client IP can make per minute and returns a standard
// OpenAI-shaped 429 once the cap is exceeded.
//
// FreeLLMAPI is a single-user tool, so the default ceiling is generous. Tune it
// with PROXY_RATE_LIMIT_RPM (requests per minute per IP); set it to 0 to turn
// rate limiting off entirely.

const WINDOW_MS = 60_000;
const DEFAULT_RPM = 120;
// Bound the IP map so a flood of distinct (e.g. spoofed) source addresses can't
// grow it without limit; expired entries are pruned opportunistically.
const MAX_TRACKED_IPS = 10_000;

interface WindowState {
  count: number;
  resetAt: number;
}

function parseLimit(): number {
  const raw = process.env.PROXY_RATE_LIMIT_RPM;
  if (raw === undefined || raw.trim() === '') return DEFAULT_RPM;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_RPM;
  return Math.floor(n);
}

interface WindowState {
  count: number;
  resetAt: number;
}

function ipOf(request: Request): string {
  // Bun does not resolve req.ip like Express does: the terminating gateway
  // usually forwards the client address and the socket carries anything left.
  const forwarded = request.headers.get('x-forwarded-for');
  const closer = forwarded ? forwarded.split(',').map(s => s.trim()).find(s => s) : undefined;
  return closer ?? request.socket?.remoteAddress ?? 'unknown';
}

function limitHeaders(limit: number, count: number, resetAt: number, retryAfter: number): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(limit),
    'X-RateLimit-Remaining': String(Math.max(0, limit - count)),
    'X-RateLimit-Reset': String(Math.ceil(resetAt / 1000)),
    'Retry-After': String(retryAfter),
  };
}

function rateLimitResponse(limit: number, state: WindowState): Response | null {
  const retryAfter = Math.max(1, Math.ceil((state.resetAt - Date.now()) / 1000));
  return new Response(JSON.stringify({
    error: {
      message: `Rate limit exceeded: more than ${limit} requests per minute. Retry in ${retryAfter}s.`,
      type: 'rate_limit_error',
    },
  }), {
    status: 429,
    headers: limitHeaders(limit, state.count, state.resetAt, retryAfter),
  });
}

function pruneWindows(windows: Map<string, WindowState>, now: number, max: number): void {
  if (windows.size > max) {
    for (const [key, value] of windows) {
      if (now >= value.resetAt) windows.delete(key);
    }
  }
}

export function createProxyRateLimiter(rpmLimit?: number) {
  const limit = rpmLimit !== undefined ? Math.floor(Math.max(0, rpmLimit)) : parseLimit();
  const windows = new Map<string, WindowState>();

  return function proxyRateLimit(request: Request): Response | null {
    if (limit === 0) return null;

    const now = Date.now();
    const ip = ipOf(request);

    let state = windows.get(ip);
    if (!state || now >= state.resetAt) {
      state = { count: 0, resetAt: now + WINDOW_MS };
      windows.set(ip, state);
    }
    state.count += 1;

    pruneWindows(windows, now, MAX_TRACKED_IPS);
    if (state.count > limit) return rateLimitResponse(limit, state);

    // No longer hitting the limit: the caller may continue.
    return null;
  };
}

// Per-IP fixed-window rate limiter for the /api/* admin surface.
//
// This is a flood guard, not the brute-force guard: dashboard login already has
// its own per-email lockout (routes/auth.ts), and the admin endpoints that
// re-verify a password — GET /api/keys/export and POST /api/keys/:id/reveal —
// get their own much tighter limiters mounted in app.ts. The broad cap therefore has to clear normal
// dashboard traffic with room to spare. Opening the dashboard fans out across
// keys, health, models, analytics, settings and profiles, and several of those
// poll, so a single user legitimately spends dozens of requests a minute.
//
// Tune with ADMIN_RATE_LIMIT_RPM (requests per minute per IP); 0 disables it.
const ADMIN_DEFAULT_RPM = 600;

function parseAdminLimit(): number {
  const raw = process.env.ADMIN_RATE_LIMIT_RPM;
  if (raw === undefined || raw.trim() === '') return ADMIN_DEFAULT_RPM;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return ADMIN_DEFAULT_RPM;
  return Math.floor(n);
}

export function createAdminRateLimiter(rpm?: number) {
  const limit = rpm !== undefined ? Math.floor(Math.max(0, rpm)) : parseAdminLimit();
  const windows = new Map<string, WindowState>();

  return function adminRateLimit(request: Request): Response | null {
    if (limit === 0) return null;

    const now = Date.now();
    const ip = ipOf(request);

    let state = windows.get(ip);
    if (!state || now >= state.resetAt) {
      state = { count: 0, resetAt: now + WINDOW_MS };
      windows.set(ip, state);
    }
    state.count += 1;

    pruneWindows(windows, now, MAX_TRACKED_IPS);
    if (state.count > limit) return rateLimitResponse(limit, state);

    return null;
  };
}
