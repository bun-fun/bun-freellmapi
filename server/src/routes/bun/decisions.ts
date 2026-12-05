import { z } from 'zod';
import { jsonResponse } from '../../lib/json.js';
import { requireInferenceAuth } from '../../lib/auth.js';
import {
  listDecisionModels, runDecision, setDecisionModelEnabled,
  decisionRetryAfterSec, DecisionError, DECISION_QUESTION_TYPES,
  type DecisionQuestion,
} from '../../services/decision.js';

// Models → Decision (dashboard) and POST /v1/decisions (with /v1/systemone as
// a System One alias) for API callers. Decision models live in media_models
// with modality 'decision'; services/decision.ts owns the chain, key pool,
// cooldowns and the ledger, so these handlers only parse, auth, and map errors
// to HTTP.

const questionSchema = z.object({
  type: z.enum(DECISION_QUESTION_TYPES),
  instructions: z.unknown().refine(v => v !== undefined && v !== null && v !== '', {
    message: 'instructions is required',
  }),
  criteria: z.unknown().optional(),
}).passthrough();

// Same contract as the upstream route: questions XOR fields, extraction needs
// a text state, and each map holds 1 to 64 entries.
const decisionBodySchema = z.object({
  model: z.string().min(1).optional(),
  state: z.unknown().refine(v => v !== undefined && v !== null && v !== '', { message: 'state is required' }),
  questions: z.record(z.string().min(1).max(100), questionSchema)
    .refine(q => Object.keys(q).length >= 1 && Object.keys(q).length <= 64, { message: 'questions must hold 1 to 64 entries' })
    .optional(),
  fields: z.record(z.string().min(1).max(100), z.object({
    type: z.enum(['text', 'number']),
    instructions: z.string().max(2000).optional(),
    decimals: z.number().int().min(0).max(10).optional(),
    unit: z.string().max(100).optional(),
  }).strict())
    .refine(f => Object.keys(f).length >= 1 && Object.keys(f).length <= 64, { message: 'fields must hold 1 to 64 entries' })
    .optional(),
}).refine(b => (b.questions !== undefined) !== (b.fields !== undefined), { message: 'Send either questions or fields' })
  .refine(b => !b.fields || typeof b.state === 'string', { message: 'Extraction requires text state' });

// Errors callers can act on (bad request, rate limit) keep their status; an
// upstream 401 means OUR provider key failed, never the caller's. /v1 prefixes
// "decision error:" the way the docs describe; dashboard routes pass the
// service message through unmodified so the cards can show it verbatim.
function decisionFailure(err: unknown, prefix = false): Response {
  const status = err instanceof DecisionError ? err.status : 502;
  const safeStatus = status >= 400 && status < 600 ? status : 502;
  const headers: Record<string, string> = {};
  if (err instanceof DecisionError) {
    const retryAfter = decisionRetryAfterSec(err);
    if (retryAfter !== undefined) headers['Retry-After'] = String(retryAfter);
  }
  const raw = err instanceof Error ? err.message : 'unknown';
  return jsonResponse({
    error: {
      message: prefix ? `decision error: ${raw}` : raw,
      type: errorType(safeStatus),
      ...(err instanceof DecisionError && err.code ? { code: err.code } : {}),
    },
  }, safeStatus, headers);
}

function errorType(status: number): string {
  return status === 400 ? 'invalid_request_error' : status === 429 ? 'rate_limit_error' : 'server_error';
}

async function readJson(req: Request): Promise<{ body?: any; res?: Response }> {
  // An empty body reads as {} — the per-card Test posts none at all, and the
  // Express routes this replaces always handed handlers a body object.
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

function invalidJson(): Response {
  return jsonResponse({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, 400);
}

// ── /v1 (API callers) ───────────────────────────────────────────────────────

export async function decisionsInferenceRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  // The decision models a caller can pin with `model` on POST /v1/decisions.
  if (path === '/v1/decisions/models' && req.method === 'GET') {
    if (!requireInferenceAuth(req)) return unauthorized();
    return jsonResponse({
      object: 'list',
      data: listDecisionModels()
        .filter(m => m.enabled)
        .map(m => ({
          id: m.modelId,
          object: 'decision_model',
          provider: m.platform,
          name: m.displayName,
          context_window: m.contextWindow,
          available: m.healthyKeyCount > 0,
        })),
    });
  }

  if ((path === '/v1/decisions' || path === '/v1/systemone') && req.method === 'POST') {
    if (!requireInferenceAuth(req)) return unauthorized();
    const { body, res } = await readJson(req);
    if (res) return res;
    const parsed = decisionBodySchema.safeParse(body);
    if (!parsed.success) {
      const detail = parsed.error.issues.map(e => `${e.path.join('.') || 'body'}: ${e.message}`).join('; ');
      return jsonResponse({ error: { message: `Invalid request: ${detail}`, type: 'invalid_request_error' } }, 400);
    }
    const { model, state, questions, fields } = parsed.data;
    try {
      const result = fields
        ? await runDecision({ state: state as string, fields }, { model })
        : await runDecision(
          { state, questions: questions as Record<string, DecisionQuestion> },
          { model },
        );
      return jsonResponse({
        object: 'decision',
        model: result.model,
        provider: result.provider,
        answers: result.answers,
        usage: result.usage,
        ...(result.modelVersion ? { model_version: result.modelVersion } : {}),
        ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
      });
    } catch (err) {
      return decisionFailure(err, true);
    }
  }

  return jsonResponse({ error: { message: 'Not Found' } }, 404);
}

// ── /api (dashboard) ────────────────────────────────────────────────────────

// What the per-card test asks: one fixed positive/negative question, keyed
// `answer` so the adapters' typed-answer check passes.
const TEST_DECISION = {
  state: 'Ordered Tuesday, arrived Thursday. Packaging was clean and nothing was missing.',
  questions: {
    answer: {
      type: 'choice' as const,
      instructions: 'Is this review positive or negative?',
      criteria: { positive: null, negative: null },
    },
  },
};

const trySchema = z.object({
  model: z.string().min(1).optional(),
  state: z.string().min(1).max(20_000),
  question: z.string().min(1).max(2_000),
  options: z.array(z.string().min(1).max(200)).min(2).max(20),
});

export async function decisionsRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === '/api/decisions/models' && req.method === 'GET') {
    return jsonResponse(listDecisionModels());
  }

  const patchMatch = path.match(/^\/api\/decisions\/models\/(\d+)$/);
  if (patchMatch && req.method === 'PATCH') {
    const id = Number(patchMatch[1]);
    if (!Number.isInteger(id) || id <= 0) return jsonResponse({ error: { message: 'Invalid model id' } }, 400);
    const { body, res } = await readJson(req);
    if (res) return res;
    const parsed = z.object({ enabled: z.boolean() }).safeParse(body);
    if (!parsed.success) return jsonResponse({ error: { message: 'Provide enabled' } }, 400);
    if (!setDecisionModelEnabled(id, parsed.data.enabled)) {
      return jsonResponse({ error: { message: 'Decision model not found' } }, 404);
    }
    return jsonResponse(listDecisionModels().find(m => m.id === id) ?? null);
  }

  // Per-card "Test": one fixed choice question, pinned to that row. Two rows
  // can share a model id (a custom relay next to its catalog entry), so the
  // pin is by row id — the only way to tell a working model from a working
  // chain.
  const testMatch = path.match(/^\/api\/decisions\/models\/(\d+)\/test$/);
  if (testMatch && req.method === 'POST') {
    const id = Number(testMatch[1]);
    if (!Number.isInteger(id) || id <= 0) return jsonResponse({ error: { message: 'Invalid model id' } }, 400);
    if (!listDecisionModels().some(m => m.id === id)) {
      return jsonResponse({ error: { message: 'Decision model not found' } }, 404);
    }
    const started = Date.now();
    try {
      const result = await runDecision(TEST_DECISION, { rowId: id, clientAgent: 'dashboard' });
      return jsonResponse({
        success: true,
        model: result.model,
        provider: result.provider,
        latencyMs: Date.now() - started,
        answer: (result.answers.answer as { choice?: string } | undefined)?.choice ?? null,
      });
    } catch (err) {
      return decisionFailure(err);
    }
  }

  if (path === '/api/decisions/try' && req.method === 'POST') {
    const { body, res } = await readJson(req);
    if (res) return res;
    const parsed = trySchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({ error: { message: 'Provide text, a question and at least two options' } }, 400);
    }
    const { model, state, question, options } = parsed.data;
    try {
      const result = await runDecision({
        state,
        questions: {
          answer: {
            type: 'choice',
            instructions: question,
            criteria: Object.fromEntries(options.map(o => [o, null])),
          },
        },
      }, { model, clientAgent: 'dashboard' });
      return jsonResponse(result);
    } catch (err) {
      return decisionFailure(err);
    }
  }

  return jsonResponse({ error: { message: 'Not Found' } }, 404);
}

function unauthorized(): Response {
  return jsonResponse({ error: { message: 'Invalid API key', type: 'authentication_error' } }, 401);
}
