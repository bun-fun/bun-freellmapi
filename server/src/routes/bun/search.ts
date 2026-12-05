import { z } from 'zod';
import { jsonResponse } from '../../lib/json.js';
import { requireInferenceAuth } from '../../lib/auth.js';
import {
  listSearchEngines, updateSearchEngine, runSearch, searchStatus,
  searchRetryAfterSec, SearchError,
} from '../../services/search.js';
import { getSyncState } from '../../services/catalog-sync.js';

// Models → Search (dashboard) and POST /v1/search (+ GET /v1/search/engines)
// for API callers. Engines come from the catalog's searchEngines registry
// (plus custom relays) in media_models with modality 'search';
// services/search.ts owns the chain, key pool, cooldowns and the ledger, so
// these handlers only parse, auth, and map errors to HTTP.

const SearchBody = z.object({
  query: z.string().min(1),
  max_results: z.number().int().positive().optional(),
  topic: z.enum(['general', 'news']).optional(),
  include_answer: z.boolean().optional(),
  engine: z.string().min(1).optional(),
});

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).optional(),
}).refine(p => p.enabled !== undefined || p.priority !== undefined, {
  message: 'Provide enabled and/or priority',
});

function searchFailure(err: unknown, prefix = false): Response {
  const status = err instanceof SearchError ? err.status : 502;
  const safeStatus = status >= 400 && status < 600 ? status : 502;
  const headers: Record<string, string> = {};
  if (err instanceof SearchError) {
    const retryAfter = searchRetryAfterSec(err);
    if (retryAfter !== undefined) headers['Retry-After'] = String(retryAfter);
  }
  const type = safeStatus === 400 ? 'invalid_request_error' : safeStatus === 429 ? 'rate_limit_error' : 'server_error';
  const raw = err instanceof Error ? err.message : 'unknown';
  return jsonResponse({
    error: {
      message: prefix ? `search error: ${raw}` : raw,
      type,
      ...(err instanceof SearchError && err.code ? { code: err.code } : {}),
    },
  }, safeStatus, headers);
}

async function readJson(req: Request): Promise<{ body?: any; res?: Response }> {
  // An empty body reads as {} — Express's req.body semantics, and what the
  // dashboard sends on bodyless POSTs.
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

export async function searchInferenceRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  // The engines a caller can pin with `engine` on POST /v1/search.
  if (path === '/v1/search/engines' && req.method === 'GET') {
    if (!requireInferenceAuth(req)) return unauthorized();
    return jsonResponse({
      object: 'list',
      data: listSearchEngines()
        .filter(e => e.enabled)
        .map(e => ({
          id: e.engineId,
          object: 'search_engine',
          provider: e.platform,
          name: e.displayName,
          available: e.healthyKeyCount > 0,
        })),
    });
  }

  if (path === '/v1/search' && req.method === 'POST') {
    if (!requireInferenceAuth(req)) return unauthorized();
    const { body, res } = await readJson(req);
    if (res) return res;
    const parsed = SearchBody.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({ error: { message: 'Invalid request: `query` is required', type: 'invalid_request_error' } }, 400);
    }
    try {
      const result = await runSearch(parsed.data.query, {
        maxResults: parsed.data.max_results,
        topic: parsed.data.topic,
        includeAnswer: parsed.data.include_answer,
        engine: parsed.data.engine,
      });
      return jsonResponse({
        query: result.query,
        ...(result.answer !== undefined ? { answer: result.answer } : {}),
        results: result.results,
        provider: result.provider,
        engine: result.engine,
      });
    } catch (err) {
      return searchFailure(err, true);
    }
  }

  return jsonResponse({ error: { message: 'Not Found' } }, 404);
}

// ── /api (dashboard) ────────────────────────────────────────────────────────

export async function searchRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  // Dashboard diagnostics only: local catalog/key/cooldown state. No provider
  // probes, license changes, catalog enrollment or bypass of the 30-day gate.
  if (path === '/api/search/status' && req.method === 'GET') {
    const { appliedVersion, appliedTier, lastSyncMs, lastError } = getSyncState();
    return jsonResponse(
      { ...searchStatus(), catalog: { appliedVersion, appliedTier, lastSyncMs, lastError } },
      200,
      { 'Cache-Control': 'no-store' },
    );
  }

  if (path === '/api/search/engines' && req.method === 'GET') {
    return jsonResponse(listSearchEngines());
  }

  const patchMatch = path.match(/^\/api\/search\/engines\/(\d+)$/);
  if (patchMatch && req.method === 'PATCH') {
    const id = Number(patchMatch[1]);
    if (!Number.isInteger(id) || id <= 0) return jsonResponse({ error: { message: 'Invalid engine id' } }, 400);
    const { body, res } = await readJson(req);
    if (res) return res;
    const parsed = patchSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } }, 400);
    }
    if (!updateSearchEngine(id, parsed.data)) {
      return jsonResponse({ error: { message: 'Search engine not found' } }, 404);
    }
    return jsonResponse(listSearchEngines().find(e => e.id === id) ?? null);
  }

  // Per-card "Test": one real search pinned to that engine row (two rows can
  // share an engine id, so the pin is by row id).
  const testMatch = path.match(/^\/api\/search\/engines\/(\d+)\/test$/);
  if (testMatch && req.method === 'POST') {
    const id = Number(testMatch[1]);
    if (!Number.isInteger(id) || id <= 0) return jsonResponse({ error: { message: 'Invalid engine id' } }, 400);
    const { body, res } = await readJson(req);
    if (res) return res;
    const parsed = z.object({ query: z.string().trim().min(1).max(400) }).safeParse(body ?? {});
    if (!parsed.success) return jsonResponse({ error: { message: 'A valid engine and query are required' } }, 400);
    try {
      return jsonResponse(await runSearch(parsed.data.query, { engineRowId: id, maxResults: 1, clientAgent: 'dashboard' }));
    } catch (err) {
      return searchFailure(err);
    }
  }

  return jsonResponse({ error: { message: 'Not Found' } }, 404);
}

function unauthorized(): Response {
  return jsonResponse({ error: { message: 'Invalid API key', type: 'authentication_error' } }, 401);
}
