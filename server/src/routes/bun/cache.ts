import { jsonResponse } from '../../lib/json.js';
import { setSetting } from '../../db/index.js';
import {
  getCacheStats,
  clearCache,
  isCacheEnabled,
  cacheTtlMs,
  cacheMaxEntries,
  cacheMaxTemperature,
  CACHE_ENABLED_SETTING,
} from '../../services/cache.js';

// Response-cache status and controls for the dashboard's Analytics card.
// "saved" tokens are provider tokens that hits avoided spending, i.e. the
// free-tier quota the cache gave back.

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text().catch(() => '');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function cacheRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === '/api/cache/stats' && req.method === 'GET') {
    const stats = getCacheStats();
    return jsonResponse({
      enabled: isCacheEnabled(),
      ttlSeconds: Math.round(cacheTtlMs() / 1000),
      maxEntries: cacheMaxEntries(),
      maxTemperature: cacheMaxTemperature(),
      ...stats,
      savedTokens: stats.savedPromptTokens + stats.savedCompletionTokens,
    });
  }

  // Toggle the cache at runtime (no restart). Persisted in settings, which wins
  // over the RESPONSE_CACHE env var. Clears the value to fall back to the env
  // default when `enabled` is null.
  if (path === '/api/cache/config' && req.method === 'PUT') {
    const body = await readJson(req);
    if (body === undefined) {
      return jsonResponse({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, 400);
    }
    const { enabled } = (body ?? {}) as { enabled?: boolean | null };
    if (enabled === null) {
      setSetting(CACHE_ENABLED_SETTING, '');
    } else if (typeof enabled === 'boolean') {
      setSetting(CACHE_ENABLED_SETTING, enabled ? '1' : '0');
    } else {
      return jsonResponse({ error: { message: '`enabled` must be a boolean or null', type: 'invalid_request_error' } }, 400);
    }
    return jsonResponse({ enabled: isCacheEnabled() });
  }

  // Flush the cache (e.g. after changing keys/models, or to force fresh answers).
  if (path === '/api/cache' && req.method === 'DELETE') {
    return jsonResponse({ cleared: clearCache() });
  }

  return jsonResponse({ error: { message: 'Not Found' } }, 404);
}
