import { getDb } from '../../db/index.js';
import {
  getAllPenalties,
  getRoutingScores,
  setRoutingStrategy,
  setCustomWeights,
  getKeySelectionStrategy,
  setKeySelectionStrategy,
  setPeakHoursConfig,
} from '../../services/router.js';
import type { RoutingStrategy, RoutingWeights, KeySelectionStrategy, PeakHoursConfig } from '../../services/scoring.js';
import { jsonResponse } from '../../lib/json.js';
import { parseBudget } from '../../lib/budget.js';
import { getActiveProfileId } from '../../services/profile-models.js';
import {
  MIN_COOLDOWN_CEILING_MS, MAX_COOLDOWN_CEILING_MS,
  getCooldownCeilingMs, setCooldownCeilingMs,
} from '../../services/ratelimit.js';
import { getPenaltyInspector, clearRouterPressure } from '../../services/penalty-inspector.js';

// Named chains (#895/#1021). `fallback_config` is the chain only for an install
// with no active profile: once one is active it is authoritative even when it is
// EMPTY — falling through to the global table is what made two different empty
// chains show (and save) the same configuration. `?profile=<id>` pins the read
// and the write to that chain (#1047), so a save queued while another chain is
// activated lands in the chain the click was made on, not whichever is active by
// now.

const PROFILE_CHAIN_SQL = `
    SELECT m.id AS model_db_id, pm.priority AS chain_priority, pm.enabled AS chain_enabled,
           fc.priority AS catalog_priority,
           m.platform, m.model_id, m.display_name, m.intelligence_rank,
           m.speed_rank, m.size_label, m.rpm_limit, m.rpd_limit,
           m.monthly_token_budget
    FROM models m
    LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
    LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
    WHERE m.enabled = 1
`;

/** First the chain's own rows in their stored order, then every model the chain
 *  does not name, numbered after the last stored priority. Nothing is written:
 *  a model the chain has not named yet renders switched OFF, and turning it on
 *  is the PUT, which writes the row into the chain. */
function orderProfileRows(rows: any[]): any[] {
  const inChain = rows.filter(r => r.chain_priority != null);
  const rest = rows.filter(r => r.chain_priority == null);
  inChain.sort((a, b) => a.chain_priority - b.chain_priority || a.model_db_id - b.model_db_id);
  rest.sort((a, b) =>
    (a.catalog_priority ?? Number.MAX_SAFE_INTEGER) - (b.catalog_priority ?? Number.MAX_SAFE_INTEGER)
    || a.model_db_id - b.model_db_id);
  const maxStored = inChain.length ? inChain[inChain.length - 1].chain_priority : 0;
  return [
    ...inChain.map(r => ({ ...r, priority: r.chain_priority, enabled: r.chain_enabled })),
    ...rest.map((r, i) => ({ ...r, priority: maxStored + 1 + i, enabled: 0 })),
  ];
}

/** Resolve the chain a read/write targets: `?profile=` when given, else the
 *  active profile, else null (the global fallback_config). A missing or
 *  malformed id is a 404, not "no profile". */
function resolveProfileId(db: any, url: URL): { id: number | null; response?: Response } {
  const requestedRaw = url.searchParams.get('profile');
  if (requestedRaw === null) return { id: getActiveProfileId(db) };
  const requested = Number.parseInt(requestedRaw, 10);
  if (!Number.isInteger(requested) || requested <= 0
    || !db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(requested)) {
    return { id: null, response: jsonResponse({ error: { message: `no such profile: ${requestedRaw}` } }, 404) };
  }
  return { id: requested };
}

export async function fallbackRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  // Get fallback chain (with dynamic penalties)
  if (path === '/api/fallback' && req.method === 'GET') {
    const db = getDb();
    const { id: profileId, response } = resolveProfileId(db, url);
    if (response) return response;
    const rows = profileId != null
      ? orderProfileRows(db.prepare(PROFILE_CHAIN_SQL).all(profileId) as any[])
      : db.prepare(`
        SELECT fc.model_db_id, fc.priority, fc.enabled,
               m.platform, m.model_id, m.display_name, m.intelligence_rank,
               m.speed_rank, m.size_label, m.rpm_limit, m.rpd_limit,
               m.monthly_token_budget
        FROM fallback_config fc
        JOIN models m ON m.id = fc.model_db_id
        ORDER BY fc.priority ASC
      `).all() as any[];

    // Count usable keys per platform — enabled AND healthy/unknown status.
    // Unified with /token-usage and the routing scorer (#456): a disabled or
    // invalid key adds no capacity, and the budget pooling must be computed
    // from the same key set everywhere.
    const keyCounts = db.prepare(`
      SELECT platform, COUNT(*) as count
      FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown')
      GROUP BY platform
    `).all() as { platform: string; count: number }[];
    const keyCountMap = new Map(keyCounts.map(k => [k.platform, k.count]));

    // Get current dynamic penalties
    const penalties = getAllPenalties();
    const penaltyMap = new Map(penalties.map(p => [p.modelDbId, p]));

    const result = rows.map(r => {
      const penalty = penaltyMap.get(r.model_db_id);
      return {
        modelDbId: r.model_db_id,
        priority: r.priority,
        effectivePriority: r.priority + (penalty?.penalty ?? 0),
        penalty: penalty?.penalty ?? 0,
        rateLimitHits: penalty?.count ?? 0,
        enabled: r.enabled === 1,
        platform: r.platform,
        modelId: r.model_id,
        displayName: r.display_name,
        intelligenceRank: r.intelligence_rank,
        speedRank: r.speed_rank,
        sizeLabel: r.size_label,
        rpmLimit: r.rpm_limit,
        rpdLimit: r.rpd_limit,
        monthlyTokenBudget: r.monthly_token_budget,
        monthlyTokenBudgetTokens: parseBudget(r.monthly_token_budget),
        keyCount: keyCountMap.get(r.platform) ?? 0,
      };
    });

    return jsonResponse(result);
  }

  // Update fallback config (reorder, toggle)
  if (path === '/api/fallback' && req.method === 'PUT') {
    const db = getDb();
    const { id: profileId, response } = resolveProfileId(db, url);
    if (response) return response;
    try {
      const body = await req.json() as Array<{ modelDbId: number; priority: number; enabled: boolean }>;
      const entries = Array.isArray(body) ? body : [];
      if (profileId != null) {
        // UPSERT, not UPDATE-only: in a hand-built chain most of the listed
        // models have no row yet, which is the normal state of every model in
        // one. An UPDATE-only write matched nothing, so an empty chain could
        // never gain its first model — and the edit was redirected into the
        // single global table shared by every chain (#1021).
        const upsert = db.prepare(`
          INSERT INTO profile_models (profile_id, model_db_id, priority, enabled)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(profile_id, model_db_id)
          DO UPDATE SET priority = excluded.priority, enabled = excluded.enabled
        `);
        db.transaction(() => {
          for (const entry of entries) {
            upsert.run(profileId, entry.modelDbId, entry.priority, entry.enabled ? 1 : 0);
          }
        })();
      } else {
        db.prepare('BEGIN TRANSACTION').run();
        try {
          for (const entry of entries) {
            db.prepare(`
              UPDATE fallback_config SET priority = ?, enabled = ?
              WHERE model_db_id = ?
            `).run(entry.priority, entry.enabled ? 1 : 0, entry.modelDbId);
          }
          db.prepare('COMMIT').run();
        } catch (err) {
          db.prepare('ROLLBACK').run();
          throw err;
        }
      }
      return jsonResponse({ success: true });
    } catch (err: any) {
      return jsonResponse({ error: { message: err.message } }, 400);
    }
  }

  // Sort presets
  if (path.startsWith('/api/fallback/sort/') && req.method === 'POST') {
    const preset = path.split('/').pop();
    const db = getDb();
    const activeProfileId = getActiveProfileId(db);
    const allModels = db.prepare(`
      SELECT id, intelligence_rank, speed_rank, monthly_token_budget, tpd_limit FROM models
    `).all() as any[];

    let sorted: any[];
    switch (preset) {
      case 'intelligence':
        sorted = [...allModels].sort((a, b) => a.intelligence_rank - b.intelligence_rank);
        break;
      case 'speed':
        sorted = [...allModels].sort((a, b) => a.speed_rank - b.speed_rank);
        break;
      case 'budget':
        sorted = [...allModels].sort((a, b) => {
          const aBudget = parseFloat((a.monthly_token_budget || '0').replace(/[^0-9.]/g, '')) || 0;
          const bBudget = parseFloat((b.monthly_token_budget || '0').replace(/[^0-9.]/g, '')) || 0;
          return bBudget - aBudget;
        });
        break;
      default:
        return new Response('Invalid preset', { status: 400 });
    }

    if (activeProfileId != null) {
      // Same upsert story as the PUT above: a preset sorts the list the dashboard
      // shows, which is the whole catalog seen through the chain, so a model the
      // chain has not named yet gets its row written here too — switched OFF, the
      // state it was displayed in. Sorting must never enable anything; a row
      // already in the chain keeps whatever flag it had.
      const upsert = db.prepare(`
        INSERT INTO profile_models (profile_id, model_db_id, priority, enabled)
        VALUES (?, ?, ?, 0)
        ON CONFLICT(profile_id, model_db_id) DO UPDATE SET priority = excluded.priority
      `);
      db.transaction(() => {
        for (let i = 0; i < sorted.length; i++) upsert.run(activeProfileId, sorted[i].id, i + 1);
      })();
    } else {
      db.prepare('BEGIN TRANSACTION').run();
      try {
        for (let i = 0; i < sorted.length; i++) {
          db.prepare('UPDATE fallback_config SET priority = ? WHERE model_db_id = ?')
            .run(i + 1, sorted[i].id);
        }
        db.prepare('COMMIT').run();
      } catch (err) {
        db.prepare('ROLLBACK').run();
        throw err;
      }
    }

    return jsonResponse({ success: true });
  }

  // Token usage
  if (path === '/api/fallback/token-usage' && req.method === 'GET') {
    const db = getDb();
    const now = new Date();
    const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

    const usage = db.prepare(`
      SELECT
        m.display_name, m.model_id, m.platform, m.monthly_token_budget,
        COALESCE(SUM(r.input_tokens + r.output_tokens), 0) as used
      FROM models m
      LEFT JOIN api_keys k ON k.platform = m.platform AND k.enabled = 1
      LEFT JOIN requests r ON r.model_id = m.model_id AND r.platform = m.platform
        AND r.created_at >= ?
      WHERE m.enabled = 1
      GROUP BY m.id
      ORDER BY m.intelligence_rank ASC
    `).all(firstOfMonth) as any[];

    const totalBudget = usage.reduce((sum, m) => sum + parseBudget(m.monthly_token_budget), 0);

    const totalUsed = usage.reduce((sum, m) => sum + (m.used ?? 0), 0);

    return jsonResponse({
      totalBudget,
      totalUsed,
      models: usage.map(m => ({
        displayName: m.display_name,
        // The pool legend joins its per-model rows on platform + model id, so
        // this is how the free-tier pools and this bar name the same models.
        modelId: m.model_id,
        platform: m.platform,
        budget: parseBudget(m.monthly_token_budget),
      })),
    });
  }

  // "Clear all" behind the Router pressure panel (#952): every cooldown, score
  // penalty and cross-key failure streak at once. The per-key DELETE
  // /api/keys/:id/cooldowns stays for the surgical case; this is the escape
  // hatch for a pool that cannot route at all.
  if (path === '/api/fallback/penalty-inspector' && req.method === 'DELETE') {
    return jsonResponse(clearRouterPressure());
  }

  // Penalty inspector — returns current dynamic penalties for the dashboard
  if (path === '/api/fallback/penalty-inspector' && req.method === 'GET') {
    // The dashboard's Router pressure panel reads {generatedAtMs, lookbackMinutes,
    // rows} — the snapshot getPenaltyInspector builds, with each row carrying its
    // cooldowns, recent errors and the reasons that put it here.
    return jsonResponse(getPenaltyInspector());
  }

  // Routing config — get/put routing strategy settings. GET returns the live
  // scoreboard the dashboard sorts by (per-axis breakdown + final score under
  // the active strategy's weights, matching getRoutingScores).
  if (path === '/api/fallback/routing' && req.method === 'GET') {
    return jsonResponse({ ...getRoutingScores(), cooldownCeilingMs: getCooldownCeilingMs() });
  }

  if (path === '/api/fallback/routing' && req.method === 'PUT') {
    try {
      const body = await req.json() as {
        strategy?: string;
        weights?: RoutingWeights;
        keySelectionStrategy?: KeySelectionStrategy;
        peakHours?: Partial<PeakHoursConfig>;
        cooldownCeilingMs?: number | null;
      };
      // Ceiling on automatic cooldowns (#952): 1 min .. 24 h in ms, null = no cap
      // (the escalation ladder keeps its 24h top step and 402/403 bench a day).
      // Reject it here rather than in setCooldownCeilingMs so a bad value is a
      // 400 with the range spelled out, not a 500 from the service.
      if (body.cooldownCeilingMs !== undefined && body.cooldownCeilingMs !== null) {
        const ceiling = body.cooldownCeilingMs;
        let detail: string | null = null;
        if (!Number.isInteger(ceiling)) detail = 'cooldownCeilingMs must be an integer, or null';
        else if (ceiling < MIN_COOLDOWN_CEILING_MS) {
          detail = `cooldownCeilingMs must be at least ${MIN_COOLDOWN_CEILING_MS} (1 minute)`;
        } else if (ceiling > MAX_COOLDOWN_CEILING_MS) {
          detail = `cooldownCeilingMs must be at most ${MAX_COOLDOWN_CEILING_MS} (24 hours)`;
        }
        if (detail) return jsonResponse({ error: { message: detail } }, 400);
      }
      setRoutingStrategy((body.strategy ?? 'balanced') as RoutingStrategy);
      if (body.weights) setCustomWeights(body.weights);
      if (body.keySelectionStrategy !== undefined) setKeySelectionStrategy(body.keySelectionStrategy);
      if (body.peakHours) setPeakHoursConfig(body.peakHours);
      if (body.cooldownCeilingMs !== undefined) setCooldownCeilingMs(body.cooldownCeilingMs);
      return jsonResponse({ ...getRoutingScores(), cooldownCeilingMs: getCooldownCeilingMs() });
    } catch (err: any) {
      return jsonResponse({ error: { message: err.message } }, 400);
    }
  }

  return new Response('Not Found', { status: 404 });
}
