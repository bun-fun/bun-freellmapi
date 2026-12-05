import { z } from 'zod';
import { getDb } from '../../db/index.js';
import { jsonResponse } from '../../lib/json.js';
import { monthlyBudgetScore } from '../../lib/budget.js';

// Named fallback chains — CRUD over `profiles` / `profile_models`. A chain is
// the addressable form of a routing order (`model: "auto:<name>"`), so the
// rules here are strict: the name is the address, the built-in chains are
// fixed, and a chain created empty stays empty across catalog backfills.
//
// Ported from the Express router of the same name; the service layer never
// existed for profiles, so the SQL that already passed the suite lives here.

const RESERVED_PROFILE_NAMES = [
  'auto', 'smart', 'fast', 'cheap', 'budget',
  'intelligence', 'speed', 'active', 'default',
];

const profileNameSchema = z
  .string()
  .min(1, 'Profile name cannot be empty')
  .max(20, 'Profile name must not exceed 20 characters')
  .regex(
    /^[a-zA-Z0-9-_]+$/,
    'Only Latin letters, digits, hyphens (-) and underscores (_) are allowed',
  )
  .refine(
    name => !RESERVED_PROFILE_NAMES.includes(name.toLowerCase()),
    'This name is reserved by the system',
  );

const createSchema = z.object({
  name: profileNameSchema,
  emoji: z.string().max(4).default(''),
  color: z.string().default('#6366f1'),
  sourceProfileId: z.number().optional(),
  // Start the chain with nothing in it instead of a copy of the whole catalog
  // (#895). The point of a named chain is usually "these three models, in this
  // order" — starting from 200 rows means deleting 197 of them by hand. An
  // empty chain also opts out of the catalog-sync backfill, so it stays as
  // small as the user built it.
  empty: z.boolean().default(false),
});

const updateSchema = z.object({
  name: profileNameSchema.optional(),
  emoji: z.string().max(4).optional(),
  color: z.string().optional(),
  is_favorite: z.boolean().optional(),
  sort_order: z.number().optional(),
  auto_sort: z.enum(['intelligence', 'speed', 'budget']).nullable().optional(),
  layout_config: z.string().nullable().optional(),
  auto_include_new_models: z.boolean().optional(),
  // Per-chain routing preset (#1696). NULL/omitted inherits the global
  // routing_strategy, so untouched chains behave exactly as before.
  routing_strategy: z.enum(['priority', 'balanced', 'smartest', 'fastest', 'reliable']).nullable().optional(),
});

const reorderSchema = z.array(z.object({
  modelDbId: z.number(),
  priority: z.number(),
  enabled: z.boolean(),
}));

const PROFILE_COLUMNS =
  'id, name, emoji, color, type, is_favorite, sort_order, auto_sort, routing_strategy, layout_config, auto_include_new_models, created_at';

function profileRow(db: any, id: number): any {
  return db.prepare(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE id = ?`).get(id);
}

function notFound(): Response {
  return jsonResponse({ error: { message: 'Profile not found' } }, 404);
}

async function readJson(req: Request): Promise<unknown> {
  // Empty body reads as {} — the per-chain toggles can post nothing at all.
  const text = await req.text().catch(() => '');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function invalidJson(): Response {
  return jsonResponse({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, 400);
}

export async function profilesRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;
  const db = getDb();
  const method = req.method;

  if (path === '/api/profiles' && method === 'GET') {
    const profiles = db.prepare(`
      SELECT ${PROFILE_COLUMNS}
      FROM profiles
      ORDER BY (CASE WHEN type = 'default' THEN 1 ELSE 0 END) DESC, is_favorite DESC, sort_order ASC, id ASC
    `).all();
    return jsonResponse(profiles);
  }

  if (path === '/api/profiles/active' && method === 'GET') {
    const row = db.prepare(`SELECT value FROM settings WHERE key = 'active_profile_id'`).get() as { value: string } | undefined;
    const activeProfileId = row ? (Number.parseInt(row.value, 10) || null) : null;
    return jsonResponse({ activeProfileId });
  }

  if (path === '/api/profiles/active' && method === 'POST') {
    const body = await readJson(req);
    if (body === undefined) return invalidJson();
    const profileId = (body as { profileId?: number | null } | null)?.profileId;

    if (profileId === null || profileId === undefined) {
      db.prepare(`DELETE FROM settings WHERE key = 'active_profile_id'`).run();
      return jsonResponse({ activeProfileId: null });
    }

    const profile = db.prepare('SELECT id FROM profiles WHERE id = ?').get(Number(profileId)) as any;
    if (!profile) return notFound();

    db.prepare(`
      INSERT INTO settings (key, value) VALUES ('active_profile_id', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(String(profileId));
    return jsonResponse({ activeProfileId: Number(profileId) });
  }

  const modelsMatch = path.match(/^\/api\/profiles\/(\d+)\/models$/);
  if (modelsMatch && method === 'GET') {
    const profileId = Number(modelsMatch[1]);
    if (!profileRow(db, profileId)) return notFound();

    const rows = db.prepare(`
      SELECT pm.model_db_id, pm.priority, pm.enabled,
             m.platform, m.model_id, m.display_name, m.intelligence_rank,
             m.speed_rank, m.size_label, m.rpm_limit, m.rpd_limit,
             m.tpm_limit, m.tpd_limit,
             m.monthly_token_budget
      FROM profile_models pm
      JOIN models m ON m.id = pm.model_db_id
      WHERE pm.profile_id = ? AND m.enabled = 1
      ORDER BY pm.priority ASC
    `).all(profileId) as any[];

    // Normalize SQLite 0/1 integers to proper booleans for the TypeScript client
    return jsonResponse(rows.map((r: any) => ({ ...r, enabled: r.enabled === 1 })));
  }

  if (path === '/api/profiles' && method === 'POST') {
    const body = await readJson(req);
    if (body === undefined) return invalidJson();
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } }, 400);
    }

    const { name, emoji, color, sourceProfileId, empty } = parsed.data;

    // Check for case-insensitive duplicate profile names
    const duplicate = db.prepare('SELECT id FROM profiles WHERE LOWER(name) = LOWER(?)').get(name) as any;
    if (duplicate) {
      return jsonResponse({ error: { message: `Profile with name '${name}' already exists` } }, 409);
    }

    const maxOrder = (db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS mx FROM profiles').get() as { mx: number }).mx;

    let layoutConfig: string | null = null;
    let autoSort: string | null = null;
    if (sourceProfileId) {
      const source = db.prepare('SELECT layout_config, auto_sort FROM profiles WHERE id = ?').get(sourceProfileId) as any;
      if (source) {
        layoutConfig = source.layout_config;
        autoSort = source.auto_sort;
      }
    }

    const result = db.prepare(
      'INSERT INTO profiles (name, emoji, color, type, sort_order, layout_config, auto_sort, auto_include_new_models) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(name, emoji, color, 'custom', maxOrder + 1, layoutConfig, autoSort, empty ? 0 : 1);
    const profileId = Number(result.lastInsertRowid);

    // `empty` wins over `sourceProfileId`: it is the more specific of the two
    // requests, and copying a source chain in would defeat the point of it.
    if (!empty) {
      const source = sourceProfileId
        ? db.prepare('SELECT id FROM profiles WHERE id = ?').get(sourceProfileId) as any
        : null;
      if (source) {
        db.prepare(`
          INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement)
          SELECT ?, model_db_id, priority, enabled, disabled_by_retirement
          FROM profile_models
          WHERE profile_id = ?
          ORDER BY priority ASC
        `).run(profileId, sourceProfileId);
      } else {
        copyFromDefault(db, profileId);
      }
    }

    return jsonResponse(profileRow(db, profileId), 201);
  }

  const idMatch = path.match(/^\/api\/profiles\/(\d+)$/);
  if (idMatch && (method === 'PUT' || method === 'DELETE')) {
    const profileId = Number(idMatch[1]);
    const profile = db.prepare('SELECT id, name, type FROM profiles WHERE id = ?').get(profileId) as any;
    if (!profile) return notFound();

    if (method === 'DELETE') return deleteProfile(db, profileId, profile);
    return updateProfile(req, db, profileId, profile);
  }

  const reorderMatch = path.match(/^\/api\/profiles\/(\d+)\/reorder$/);
  if (reorderMatch && method === 'PUT') {
    const profileId = Number(reorderMatch[1]);
    if (!profileRow(db, profileId)) return notFound();
    const body = await readJson(req);
    if (body === undefined) return invalidJson();
    const parsed = reorderSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } }, 400);
    }

    const transaction = db.transaction(() => {
      // A row a retirement switched off keeps that mark while it stays off, so
      // lifting the retirement can still switch it back on (#2240).
      const marked = new Set((db.prepare(
        'SELECT model_db_id FROM profile_models WHERE profile_id = ? AND disabled_by_retirement = 1',
      ).all(profileId) as { model_db_id: number }[]).map(r => r.model_db_id));
      db.prepare('DELETE FROM profile_models WHERE profile_id = ?').run(profileId);
      const insert = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement) VALUES (?, ?, ?, ?, ?)');
      for (const entry of parsed.data) {
        const keepMark = !entry.enabled && marked.has(entry.modelDbId) ? 1 : 0;
        insert.run(profileId, entry.modelDbId, entry.priority, entry.enabled ? 1 : 0, keepMark);
      }
    });
    transaction();

    return jsonResponse({ success: true });
  }

  const resetMatch = path.match(/^\/api\/profiles\/(\d+)\/reset$/);
  if (resetMatch && method === 'POST') {
    const profileId = Number(resetMatch[1]);
    if (!profileRow(db, profileId)) return notFound();

    const baselineLayout = JSON.stringify({
      viewMode: 'list',
      compactMode: false,
      limitsMode: false,
      limitsVariant: 'circle',
      sortDisabledToBottom: false,
      kanbanLayout: [{ id: 'board-default', type: 'board', title: 'Default', emoji: '📋', color: 'rgb(99, 102, 241)', collapsed: false, items: [] }],
      tierLayout: [{ id: 'tier-default', type: 'tier', title: 'Default', emoji: '📋', color: 'rgb(99, 102, 241)', collapsed: false, items: [] }],
    });

    const transaction = db.transaction(() => {
      db.prepare('UPDATE profiles SET layout_config = ?, auto_sort = NULL WHERE id = ?').run(baselineLayout, profileId);
      db.prepare('DELETE FROM profile_models WHERE profile_id = ?').run(profileId);
      db.prepare(`
        INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement)
        SELECT ?, model_db_id, priority, enabled, 0
        FROM fallback_config
        ORDER BY priority ASC
      `).run(profileId);
    });
    transaction();

    return jsonResponse(profileRow(db, profileId));
  }

  const sortMatch = path.match(/^\/api\/profiles\/(\d+)\/sort\/([^/]+)$/);
  if (sortMatch && method === 'POST') {
    const profileId = Number(sortMatch[1]);
    if (!profileRow(db, profileId)) return notFound();
    const preset = decodeURIComponent(sortMatch[2]);
    try {
      sortProfileModels(db, profileId, preset);
      return jsonResponse({ success: true, preset });
    } catch (error: any) {
      return jsonResponse({ error: { message: error?.message ?? 'Sort failed' } }, 400);
    }
  }

  return jsonResponse({ error: { message: 'Not Found' } }, 404);
}

function copyFromDefault(db: any, profileId: number) {
  // A fresh chain starts with no retirement marks: the global table it is
  // copied from carries none, and a row copied from it was never switched off
  // by a retirement.
  db.prepare(`
    INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement)
    SELECT ?, model_db_id, priority, enabled, 0
    FROM fallback_config
    ORDER BY priority ASC
  `).run(profileId);
}

async function updateProfile(req: Request, db: any, profileId: number, profile: { name: string; type: string }): Promise<Response> {
  const body = await readJson(req);
  if (body === undefined) return invalidJson();
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return jsonResponse({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } }, 400);
  }

  const isProtected = profile.type === 'default' || profile.type === 'builtin';

  // A chain's name is the address clients route with (auto:<name>), and the
  // built-in names are fixed in docs and client configs. Say so with a 403
  // rather than silently dropping the rename (#1179); an unchanged name sent
  // along with other fields still passes.
  if (isProtected && parsed.data.name !== undefined && parsed.data.name !== profile.name) {
    return jsonResponse({ error: { message: 'Built-in chains cannot be renamed' } }, 403);
  }

  // Check for case-insensitive duplicate profile names when editing name
  if (parsed.data.name !== undefined) {
    const duplicate = db.prepare('SELECT id FROM profiles WHERE LOWER(name) = LOWER(?) AND id != ?')
      .get(parsed.data.name, profileId) as any;
    if (duplicate) {
      return jsonResponse({ error: { message: `Profile with name '${parsed.data.name}' already exists` } }, 409);
    }
  }

  const updates: string[] = [];
  const values: any[] = [];
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) {
      // Block name/emoji/color edits on protected profiles
      if (isProtected && (key === 'name' || key === 'emoji' || key === 'color')) {
        continue;
      }
      if (key === 'is_favorite' || key === 'auto_include_new_models') {
        updates.push(`${key} = ?`);
        values.push(value ? 1 : 0);
      } else {
        updates.push(`${key} = ?`);
        values.push(value);
      }
    }
  }

  if (updates.length > 0) {
    values.push(profileId);
    db.prepare(`UPDATE profiles SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  }

  // If auto_sort was updated to a preset, automatically physically sort the models in DB
  if (parsed.data.auto_sort) {
    sortProfileModels(db, profileId, parsed.data.auto_sort);
  }

  return jsonResponse(profileRow(db, profileId));
}

function deleteProfile(db: any, profileId: number, profile: { type: string }): Response {
  if (profile.type === 'default' || profile.type === 'builtin') {
    return jsonResponse({ error: { message: 'Cannot delete the default profile' } }, 400);
  }
  const count = db.prepare('SELECT COUNT(*) as cnt FROM profiles').get() as { cnt: number };
  if (count.cnt <= 1) {
    return jsonResponse({ error: { message: 'Cannot delete the last profile' } }, 400);
  }

  // If the deleted profile is the currently active one, switch to Default
  const activeRow = db.prepare(`SELECT value FROM settings WHERE key = 'active_profile_id'`).get() as { value: string } | undefined;
  const activeId = activeRow ? Number.parseInt(activeRow.value, 10) : null;

  db.prepare('DELETE FROM profiles WHERE id = ?').run(profileId);

  if (activeId === profileId) {
    const defaultProf = db.prepare("SELECT id FROM profiles WHERE type = 'default' OR type = 'builtin' ORDER BY id ASC LIMIT 1").get() as { id: number } | undefined;
    const fallbackId = defaultProf?.id ?? (db.prepare('SELECT id FROM profiles ORDER BY sort_order ASC LIMIT 1').get() as { id: number } | undefined)?.id;
    if (fallbackId) {
      db.prepare(`INSERT INTO settings (key, value) VALUES ('active_profile_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(fallbackId));
    }
  }

  return jsonResponse({ success: true });
}

const SORT_PRESETS: Record<string, string> = {
  intelligence: 'm.intelligence_rank ASC',
  speed: 'm.speed_rank ASC',
};

// A sort reorders the models the chain already holds, and nothing else
// (#2240). It used to rebuild the chain from the whole catalog with every new
// row switched on, which turned a hand-built chain of three models (#895) into
// the full catalog. A chain that follows the catalog (auto_include_new_models)
// already holds every model through the catalog-sync backfill, so sorting its
// own rows still sorts the whole catalog. Rows are updated in place, so each
// keeps its enabled flag and its retirement mark.
function sortProfileModels(db: any, profileId: number, preset: string): void {
  let models: { id: number }[] = [];

  if (preset === 'budget') {
    const rows = db.prepare(`
      SELECT m.id, m.monthly_token_budget, m.tpd_limit
      FROM profile_models pm
      JOIN models m ON m.id = pm.model_db_id
      WHERE pm.profile_id = ?
      ORDER BY pm.priority ASC
    `).all(profileId) as any[];
    // Array#sort is stable, so equal budgets keep the chain's current order.
    rows.sort((a, b) => monthlyBudgetScore(b) - monthlyBudgetScore(a));
    models = rows.map(m => ({ id: m.id }));
  } else {
    // `Object.hasOwn`, not a bare index: a plain read answers for inherited
    // members too, so `constructor`/`toString` used to slip past this guard
    // (the function object is truthy) and crash `prepare()` with a 500.
    const orderBy = Object.hasOwn(SORT_PRESETS, preset) ? SORT_PRESETS[preset] : undefined;
    if (!orderBy) {
      throw new Error(`Unknown preset: ${preset}. Use: intelligence, speed, budget`);
    }
    models = db.prepare(`
      SELECT m.id
      FROM profile_models pm
      JOIN models m ON m.id = pm.model_db_id
      WHERE pm.profile_id = ?
      ORDER BY ${orderBy}, pm.priority ASC
    `).all(profileId) as { id: number }[];
  }

  const update = db.prepare('UPDATE profile_models SET priority = ? WHERE profile_id = ? AND model_db_id = ?');
  db.transaction(() => {
    for (let i = 0; i < models.length; i++) update.run(i + 1, profileId, models[i].id);
  })();
}
