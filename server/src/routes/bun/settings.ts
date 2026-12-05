import { getUnifiedApiKey, regenerateUnifiedKey, getDb, setSetting, getSetting } from '../../db/index.js';
import { jsonResponse } from '../../lib/json.js';
import { probeProxyUrl, DEFAULT_PROXY_PROBE_TARGET, getProxyBypassPlatforms } from '../../lib/proxy.js';
import { getProvider } from '../../providers/index.js';
import type { Platform } from '@freellmapi/shared/types.js';
import { z } from 'zod';
import { getAppVersion } from '../../lib/app-version.js';
import { UPDATE_CHECK_SETTING, isAutoUpdateCheckEnabled } from './update.js';
import {
  isUnifyEnabled,
  setUnifyEnabled,
  getUnifyOverrides,
  setUnifyOverrides,
  unifyOverridesSchema,
} from '../../services/model-groups.js';
import {
  getSavedFusionConfig,
  setSavedFusionConfig,
  getFusionMaxK,
  savedFusionConfigSchema,
} from '../../services/fusion.js';
import {
  compressionUpdateSchema,
  getCompressionConfig,
  setCompressionConfig,
} from '../../services/compression/config.js';
import { getClaudeModelMap, setClaudeModelMap } from '../../services/anthropic-map.js';
import { getGeminiModelMap, setGeminiModelMap } from '../../services/gemini-map.js';
import { getOllamaEmulationMode } from './ollama.js';
import { listUrlTokens, mintUrlToken, revokeUrlToken } from '../../services/url-tokens.js';
import { MCP_ENABLED_SETTING, isMcpServerEnabled } from './mcp.js';
import {
  getMinReliabilityFloor, setMinReliabilityFloor,
  isProviderMomentAttributionEnabled, setProviderMomentAttribution,
} from '../../services/router.js';

/**
 * What the proxy probe should call: the /models endpoint of a provider the
 * operator actually holds an enabled key for, preferring one that is not
 * bypassing the proxy. PROXY_TEST_URL overrides everything.
 */
function proxyProbeTarget(): string {
  const override = (process.env.PROXY_TEST_URL ?? '').trim();
  if (override) return override;

  let platforms: { platform: string }[] = [];
  try {
    platforms = getDb().prepare(
      `SELECT DISTINCT platform FROM api_keys WHERE enabled = 1 ORDER BY platform`,
    ).all() as { platform: string }[];
  } catch {
    return DEFAULT_PROXY_PROBE_TARGET;
  }

  const bypassed = new Set(getProxyBypassPlatforms());
  const candidates = [
    ...platforms.filter(row => !bypassed.has(row.platform)),
    ...platforms.filter(row => bypassed.has(row.platform)),
  ];
  for (const row of candidates) {
    if (row.platform === 'custom') continue;
    const url = (getProvider(row.platform as Platform) as { modelsUrl?: string } | undefined)?.modelsUrl;
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return url;
  }
  return DEFAULT_PROXY_PROBE_TARGET;
}

export async function settingsRoute(req: Request, _url: URL): Promise<Response> {
  const path = new URL(req.url).pathname;

  // App version
  if (path === '/api/settings/version' && req.method === 'GET') {
    return jsonResponse({ version: getAppVersion() });
  }

  // Opt-in for the dashboard's automatic release reminder (#782). Off unless
  // the operator turns it on: a self-hosted install must not contact GitHub
  // on page load on behalf of someone who never asked it to. The manual
  // checker in Settings is a separate surface and is unaffected by this flag.
  if (path === '/api/settings/update-check') {
    if (req.method === 'GET') {
      return jsonResponse({ enabled: isAutoUpdateCheckEnabled() });
    }
    if (req.method === 'PUT') {
      const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(await req.json());
      if (!parsed.success) {
        return jsonResponse({
          error: {
            message: `Invalid update check setting: ${parsed.error.issues.map(e => e.message).join(', ')}`,
            type: 'invalid_request_error',
          },
        }, 400);
      }
      setSetting(UPDATE_CHECK_SETTING, parsed.data.enabled ? '1' : '0');
      return jsonResponse({ enabled: isAutoUpdateCheckEnabled() });
    }
  }

  // MCP server toggle (#925): the /mcp surface exposes provider health, usage
  // stats and a routing control to anything holding the unified key, so it is
  // opt-in rather than always-on. The stored default is decided once by the
  // baseline migration (existing installs keep it on, fresh installs start
  // off); this endpoint only flips it, read per request so no restart is needed.
  if (path === '/api/settings/enable-mcp') {
    if (req.method === 'GET') {
      return jsonResponse({ enabled: isMcpServerEnabled() });
    }
    if (req.method === 'PUT') {
      let body: unknown;
      try { body = await req.json(); } catch { body = undefined; }
      const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(body);
      if (!parsed.success) {
        return jsonResponse({
          error: {
            message: `Invalid MCP setting: ${parsed.error.issues.map(e => e.message).join(', ')}`,
            type: 'invalid_request_error',
          },
        }, 400);
      }
      setSetting(MCP_ENABLED_SETTING, parsed.data.enabled ? '1' : '0');
      return jsonResponse({ enabled: isMcpServerEnabled() });
    }
  }

  // Minimum reliability floor: drop models whose observed success rate falls
  // below this decimal (0.8 = 80%) from routing. Under-observed models stay in
  // the exploration pool, and the floor never empties the whole chain. null =
  // disabled (the default for existing installs). Takes effect on the next
  // request — no restart needed.
  if (path === '/api/settings/min-reliability-floor') {
    if (req.method === 'GET') {
      return jsonResponse({ floor: getMinReliabilityFloor() ?? null });
    }
    if (req.method === 'PUT') {
      let body: unknown;
      try { body = await req.json(); } catch { body = undefined; }
      const parsed = z.object({ floor: z.number().min(0).max(1).nullable().optional() })
        .safeParse(body);
      if (!parsed.success || parsed.data.floor === undefined) {
        return jsonResponse({
          error: {
            message: 'Invalid min-reliability-floor: send {"floor": 0..1 | null}',
            type: 'invalid_request_error',
          },
        }, 400);
      }
      try {
        setMinReliabilityFloor(parsed.data.floor);
        return jsonResponse({ floor: getMinReliabilityFloor() ?? null });
      } catch (err: any) {
        return jsonResponse({
          error: {
            message: `Invalid min-reliability-floor: ${err.message}`,
            type: 'invalid_request_error',
          },
        }, 400);
      }
    }
  }

  // Provider-moment failure attribution (opt-in, #1347): tag 429 / 5xx /
  // timeout / transport failures as the provider's bad minute so they steer the
  // key without counting against the model's reliability. Off by default; the
  // ROUTER_PROVIDER_MOMENT_ATTRIBUTION env var pins the behaviour when set.
  if (path === '/api/settings/provider-moment-attribution') {
    if (req.method === 'GET') {
      return jsonResponse({ enabled: isProviderMomentAttributionEnabled() });
    }
    if (req.method === 'PUT') {
      let body: unknown;
      try { body = await req.json(); } catch { body = undefined; }
      const parsed = z.object({ enabled: z.boolean() }).safeParse(body);
      if (!parsed.success) {
        return jsonResponse({
          error: {
            message: 'Invalid provider-moment-attribution: send {"enabled": true|false}',
            type: 'invalid_request_error',
          },
        }, 400);
      }
      setProviderMomentAttribution(parsed.data.enabled);
      return jsonResponse({ enabled: isProviderMomentAttributionEnabled() });
    }
  }

  // Unified API key
  if (path === '/api/settings/api-key') {
    if (req.method === 'GET') {
      return jsonResponse({ apiKey: getUnifiedApiKey() });
    }
    if (req.method === 'POST' && path.endsWith('/regenerate')) {
      const newKey = regenerateUnifiedKey();
      return jsonResponse({ apiKey: newKey });
    }
  }

  // Proxy settings
  if (path === '/api/settings/proxy' && req.method === 'GET') {
    const db = getDb();
    const rows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'proxy_%'").all() as { key: string; value: string }[];
    const settings: Record<string, any> = {};
    for (const r of rows) settings[r.key] = r.value;
    return jsonResponse(settings);
  }

  // Test proxy connectivity WITHOUT saving (#863). The dashboard's "Test"
  // button sends the DRAFT value; an empty body falls back to the saved proxy
  // URL. The probe never persists anything.
  if (path === '/api/settings/proxy/test' && req.method === 'POST') {
    let body: { proxyUrl?: string } | undefined = {};
    try { body = (await req.json()) as { proxyUrl?: string }; } catch { /* empty body → probe the saved URL */ }
    return jsonResponse(await probeProxyUrl(body?.proxyUrl, { targetUrl: proxyProbeTarget() }));
  }

  // Compression settings — always routed through the compression service so
  // the stored shape (setting key `compression`) is exactly what the pipeline
  // reads; raw read/write here would save to a key the pipeline never loads.
  if (path === '/api/settings/compression') {
    if (req.method === 'GET') {
      return jsonResponse(getCompressionConfig());
    }
    if (req.method === 'PUT') {
      try {
        const parsed = compressionUpdateSchema.safeParse(await req.json());
        if (!parsed.success) {
          return jsonResponse({
            error: {
              message: `Invalid compression config: ${parsed.error.issues.map(e => e.message).join(', ')}`,
              type: 'invalid_request_error',
            },
          }, 400);
        }
        return jsonResponse(setCompressionConfig(parsed.data));
      } catch (err: any) {
        return jsonResponse({ error: { message: err.message } }, 400);
      }
    }
  }

  // Fusion settings — GET/PUT return the full { config, maxK } shape the
  // dashboard's Fusion page renders (config.mode/models/judge/k/strategy/
  // expose_panel). PUT dedupes the panel and clamps k to the operator cap via
  // the fusion service, so the stored value always passes savedFusionConfigSchema.
  if (path === '/api/settings/fusion') {
    if (req.method === 'GET') {
      return jsonResponse({ config: getSavedFusionConfig(), maxK: getFusionMaxK() });
    }
    if (req.method === 'PUT') {
      try {
        const body = await req.json();
        // Validate before persisting: an invalid body would otherwise be stored
        // verbatim and become unreadable — getSavedFusionConfig falls back to
        // the default and every dashboard save silently reverts.
        const parsed = savedFusionConfigSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse({ error: { message: 'Invalid fusion config: ' + parsed.error.issues.map(e => e.message).join(', ') } }, 400);
        }
        return jsonResponse({ config: setSavedFusionConfig(parsed.data), maxK: getFusionMaxK() });
      } catch (err: any) {
        return jsonResponse({ error: { message: err.message } }, 400);
      }
    }
  }

  // Unify settings — returns { enabled, overrides } and accepts partial updates.
  // The overrides object (merges + splits) is what the frontend reads to show
  // per-provider split/merge controls on the model detail page.
  if (path === '/api/settings/unify') {
    if (req.method === 'GET') {
      return jsonResponse({ enabled: isUnifyEnabled(), overrides: getUnifyOverrides() });
    }
    if (req.method === 'PUT') {
      try {
        const body = await req.json() as { enabled?: boolean; overrides?: unknown };
        if (body.enabled !== undefined) setUnifyEnabled(body.enabled);
        if (body.overrides !== undefined) setUnifyOverrides(body.overrides);
        return jsonResponse({ enabled: isUnifyEnabled(), overrides: getUnifyOverrides() });
      } catch (err: any) {
        return jsonResponse({ error: { message: err.message } }, 400);
      }
    }
  }

  // Anthropic model map — GET returns the current family→model mapping, PUT
  // accepts a partial patch and persists the merged result.
  if (path === '/api/settings/anthropic-map') {
    if (req.method === 'GET') {
      return jsonResponse({ map: getClaudeModelMap() });
    }
    if (req.method === 'PUT') {
      try {
        const body = await req.json();
        return jsonResponse({ map: setClaudeModelMap(body) });
      } catch (err: any) {
        return jsonResponse({ error: { message: err.message } }, 400);
      }
    }
  }

  // Gemini model map — mirrors anthropic-map: partial PUT, zod errors from
  // setGeminiModelMap flattened into a 400 detail string.
  if (path === '/api/settings/gemini-map') {
    if (req.method === 'GET') {
      return jsonResponse({ map: getGeminiModelMap() });
    }
    if (req.method === 'PUT') {
      try {
        return jsonResponse({ map: setGeminiModelMap(await req.json()) });
      } catch (err: any) {
        const detail = err?.errors
          ? err.errors.map((e: any) => (e.path?.length ? `${e.path.join('.')}: ${e.message}` : e.message)).slice(0, 5).join(', ')
          : (err?.message ?? 'invalid');
        return jsonResponse({ error: { message: `Invalid Gemini model map: ${detail}`, type: 'invalid_request_error' } }, 400);
      }
    }
  }

  // Agent compatibility (#411): how permissive the Ollama/Claude-Code emulation
  // surfaces are for unauthenticated local clients.
  const compatibilitySchema = z.object({
    ollamaEmulation: z.enum(['off', 'open-loopback', 'key-required']).optional(),
    exposeClaudeDiscoveryAliases: z.boolean().optional(),
  }).strict();

  if (path === '/api/settings/agent-compatibility') {
    if (req.method === 'GET') {
      return jsonResponse({
        ollamaEmulation: getOllamaEmulationMode(),
        exposeClaudeDiscoveryAliases: getSetting('expose_cc_discovery_aliases') === '1',
      });
    }
    if (req.method === 'PUT') {
      let body: unknown;
      try { body = await req.json(); } catch { body = undefined; }
      const parsed = compatibilitySchema.safeParse(body);
      if (!parsed.success) {
        return jsonResponse({
          error: {
            message: `Invalid agent compatibility settings: ${parsed.error.issues.map(error => error.message).join(', ')}`,
            type: 'invalid_request_error',
          },
        }, 400);
      }
      if (parsed.data.ollamaEmulation) setSetting('ollama_emulation', parsed.data.ollamaEmulation);
      if (parsed.data.exposeClaudeDiscoveryAliases !== undefined) {
        setSetting('expose_cc_discovery_aliases', parsed.data.exposeClaudeDiscoveryAliases ? '1' : '0');
      }
      return jsonResponse({
        ollamaEmulation: getOllamaEmulationMode(),
        exposeClaudeDiscoveryAliases: getSetting('expose_cc_discovery_aliases') === '1',
      });
    }
  }

  // URL tokens (#521): mint/revoke the /t/<token> share links.
  if (path === '/api/settings/url-tokens' && req.method === 'GET') {
    return jsonResponse({ tokens: listUrlTokens() });
  }
  if (path === '/api/settings/url-tokens' && req.method === 'POST') {
    const parsed = z.object({ label: z.string().max(120).optional() }).safeParse(await req.json());
    if (!parsed.success) {
      return jsonResponse({ error: { message: 'Invalid URL token label', type: 'invalid_request_error' } }, 400);
    }
    return jsonResponse(mintUrlToken(parsed.data.label ?? ''), 201);
  }
  if (path.startsWith('/api/settings/url-tokens/') && req.method === 'DELETE') {
    const id = Number.parseInt(path.slice('/api/settings/url-tokens/'.length), 10);
    if (!Number.isInteger(id) || id <= 0) {
      return jsonResponse({ error: { message: 'Invalid URL token id', type: 'invalid_request_error' } }, 400);
    }
    if (!revokeUrlToken(id)) {
      return jsonResponse({ error: { message: 'Active URL token not found', type: 'not_found_error' } }, 404);
    }
    return new Response(null, { status: 204 });
  }

  return new Response('Not Found', { status: 404 });
}
