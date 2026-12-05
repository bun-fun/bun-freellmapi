import { z } from 'zod';
import { jsonResponse } from '../../lib/json.js';
import { requireInferenceAuth } from '../../lib/auth.js';
import { runModerations, ModerationError } from '../../services/moderation.js';

// POST /v1/moderations — OpenAI-compatible content-moderation shim. services/
// moderation.ts owns the model catalog, the cross-platform failover chain and
// the monthly-cap gate; this handler only authenticates, validates the body,
// and maps ModerationError back to HTTP.

const moderationBody = z.object({
  model: z.string().optional(),
  input: z.union([z.string(), z.array(z.string())]),
});

function invalidJson(): Response {
  return jsonResponse({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, 400);
}

async function readJson(req: Request): Promise<{ body?: unknown; res?: Response }> {
  // An empty body reads as {} — the dashboard posts bodyless PATCH/POSTs.
  let text: string;
  try {
    text = await req.text();
  } catch {
    return { res: invalidJson() };
  }
  if (!text.trim()) return { body: {} };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { res: invalidJson() };
  }
}

export async function moderationRoute(req: Request, url: URL): Promise<Response> {
  if (url.pathname !== '/v1/moderations' || req.method !== 'POST') {
    return jsonResponse({ error: { message: 'Not Found' } }, 404);
  }

  if (!requireInferenceAuth(req)) {
    return jsonResponse({ error: { message: 'Invalid API key', type: 'authentication_error' } }, 401);
  }

  const { body, res } = await readJson(req);
  if (res) return res;

  const parsed = moderationBody.safeParse(body);
  if (!parsed.success) {
    return jsonResponse({
      error: { message: parsed.error.issues.map(e => e.message).join(', '), type: 'invalid_request_error' },
    }, 400);
  }

  const { model, input } = parsed.data;
  const inputs = Array.isArray(input) ? input : [input];
  if (inputs.length === 0) {
    return jsonResponse({ error: { message: 'input must not be empty', type: 'invalid_request_error' } }, 400);
  }

  try {
    const { provider, model: usedModel, result } = await runModerations(model, inputs);
    const upstream = result as { id?: string; results?: unknown[] };
    return jsonResponse({
      id: upstream.id ?? `modr-${Date.now()}`,
      model: usedModel,
      results: upstream.results ?? [],
      _provider: provider,
    });
  } catch (err) {
    const status = err instanceof ModerationError ? err.status : 502;
    const safeStatus = status >= 400 && status < 600 ? status : 502;
    const headers: Record<string, string> = {};
    // A monthly-cap exhaustion carries the seconds until the reset so a client
    // backs off to the right moment instead of hammering a bare 429 (#1158).
    if (err instanceof ModerationError && err.retryAfterSec !== undefined) {
      headers['Retry-After'] = String(Math.max(1, Math.ceil(err.retryAfterSec)));
    }
    return jsonResponse({
      error: {
        message: err instanceof Error ? err.message : 'moderation request failed',
        type: safeStatus === 429 ? 'rate_limit_error' : 'server_error',
      },
    }, safeStatus, headers);
  }
}