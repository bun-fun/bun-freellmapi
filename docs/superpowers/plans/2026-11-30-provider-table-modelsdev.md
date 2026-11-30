# Provider Registry Table + Premium→models.dev Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the hardcoded provider registry into a `providers` SQLite table (seed builtins at boot, allow user platforms to be created/edited/deleted through a new admin API), and replace the dead premium/license stubs with models.dev as the live catalog source.

**Architecture:** New `services/provider-registry.ts` owns a `BUILTIN_PROVIDERS` data list, a seed pass (`seedBuiltinProviders`), and a registry Map built from the table (`loadProviderRegistry`); `providers/index.ts` keeps the dedicated adapter classes but re-wires `register()` into factories + a zero-DB builtin fallback Map. A new `routes/bun/providers.ts` serves `/api/providers` CRUD behind the existing dashboard session gate, and `keys.ts` switches its static `PLATFORMS` allowlist to a runtime list that includes user platforms. Part 2 persists models-dev sync state into `settings`, rewrites `routes/bun/premium.ts` (live `/sync`, 410s for `/key` + `/portal`), and reworks the client PremiumPage into a catalog-sync status page.

**Tech Stack:** Bun + `bun:sqlite` (Db type), vitest-style `bun test` in `server/src/__tests__/`, zod v4, Vite + React 19 client with TanStack Query, i18n JSON locale files.

**Spec:** `docs/superpowers/specs/2026-11-30-provider-table-modelsdev-design.md`

## Global Constraints

- Schema is **migration-driven** in this fork: `db/index.ts` contains no `CREATE TABLE`; one migration file + registration in `db/migrate/defaults.ts` is the only schema mechanism. Do not invent a second one.
- `'custom'` platform NEVER goes in the `providers` table (per-key `baseUrl` semantics; still built by `resolveProvider('custom', baseUrl)` with `CUSTOM_PROVIDER_TIMEOUT_MS = 120000`).
- Dedicated adapter classes stay in code; the table only overrides `name/base_url/options/enabled`. Dedicated rows: `base_url`/`options` are stored but NOT applied to the adapter instance; only `enabled` gates them.
- Zero-DB fallback: before `initProviderRegistry(db)` runs (or if the DB read fails), `getProvider`/`hasProvider`/`getAllProviders` resolve against a pure-code builtin Map so the ~50 provider tests that never call `initDb()` keep passing.
- Timestamps in the `providers` table are INTEGER milliseconds (`Math.floor(Date.now())`).
- `active`/`syncIntervalMs` in GET /api/premium are env-driven read-only (`MODELS_DEV_SYNC_DISABLED=1`, `modelsDevSyncIntervalMs()`). No settings keys, no UI.
- Commit footer: `Co-Authored-By: Claude Code <noreply@anthropic.com>`. Never stage `.openclaude/`.
- Test command: `cd server && bun test <path>`; type check: `cd client && bunx tsc --noEmit` and `cd server && bunx tsc --noEmit` (verify each still passes where it passed before).

## Review Focus

1. **Fresh install boot (no DB file):** dev mode now auto-applies migrations for a missing/uninitialised DB (done in `db/index.ts`, see Task 1 note) — a brand-new checkout with no `data/` dir must boot with a full schema and seeded `providers` rows. Expect: server starts, `SELECT COUNT(*) FROM providers` > 0.
2. **User platform key add:** operator creates platform `mypy` via `POST /api/providers`, then adds a key via `POST /api/keys` with `platform: 'mypy'`. Expect: accepted (dynamic enum), while a nonsense platform still 400s listing the allowed values.
3. **Upgrade seed semantics:** release fixes a builtin `baseUrl`; boot refreshes only rows with `modified_at IS NULL`. Expect: user-edited rows byte-identical after boot; `enabled=0` preserved on refreshed rows.
4. **Sync fetch failure:** models.dev fetch rejects. Expect: `models_dev_last_error` written, `models_dev_last_sync_ms` UNCHANGED, `POST /api/premium/sync` → 502, dashboard still shows last-good counts.
5. **Delete user platform with keys+models present:** keys rows and models rows are untouched (`models.enabled` stays 1); the platform just disappears from the registry so its models stop routing. Expect: DELETE response carries a `notice` explaining both.

---

## Task 1: `providers` table migration

**Files:**
- Create: `server/src/db/migrations/20261130_000001_providers_table.ts`
- Modify: `server/src/db/migrate/defaults.ts` (import + list entry, follow the literal-filename pattern of the last two entries)
- Test: `server/src/__tests__/db/providers-table.test.ts`

**Interfaces:**
- Produces: table `providers (id INTEGER PK AUTOINCREMENT, platform TEXT NOT NULL UNIQUE, name TEXT NOT NULL, adapter TEXT NOT NULL DEFAULT 'openai_compat', base_url TEXT, options TEXT, enabled INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'builtin', modified_at INTEGER, created_at INTEGER, updated_at INTEGER)`.

Note: `server/src/db/index.ts` was already changed this session so dev mode auto-applies migrations when no `migrations` table exists (replacing the `process.exit(1)` hint). It is uncommitted; fold it into this task's commit.

- [ ] **Step 1: Write the failing test** — `server/src/__tests__/db/providers-table.test.ts`: follow the pattern of `src/__tests__/db/custom-model-endpoint-identity.test.ts` (`initDb(':memory:')` style via its helpers). After init: `SELECT COUNT(*) AS c FROM providers` row exists (count 0, table present); `PRAGMA table_info(providers)` includes `platform`, `modified_at`, `source`.
- [ ] **Step 2: Run test to verify it fails** — `cd server && bun test src/__tests__/db/providers-table.test.ts`; expect "no such table: providers".
- [ ] **Step 3: Write the migration** — `up(db)`: `CREATE TABLE IF NOT EXISTS providers (…)` per the interface block + `CREATE INDEX IF NOT EXISTS idx_providers_platform ON providers(platform)` (redundant with UNIQUE but cheap and explicit for the dynamic-enum query). `down(db)`: `DROP TABLE IF EXISTS providers`.
- [ ] **Step 4: Register in `defaults.ts`** — `import * as providersTable from '../migrations/20261130_000001_providers_table.ts';` and append `{ filename: '20261130_000001_providers_table.ts', module: providersTable }` to `DEFAULT_MIGRATIONS`.
- [ ] **Step 5: Run test to verify it passes** — same command; PASS. Also `cd server && bun test src/__tests__/db/` — failures identical to the pre-existing 12 (verified baseline this session: `vi.resetModules` + migration round-trip failures, unrelated).
- [ ] **Step 6: Commit** — include the pending `db/index.ts` dev-auto-migrate change:

```bash
git add server/src/db/index.ts server/src/db/migrations/20261130_000001_providers_table.ts server/src/db/migrate/defaults.ts server/src/__tests__/db/providers-table.test.ts
git commit -m "feat(db): add providers table; auto-migrate fresh dev databases

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 2: `provider-registry.ts` service + index.ts re-wiring

**Files:**
- Create: `server/src/services/provider-registry.ts`
- Modify: `server/src/providers/index.ts` (becomes a thin re-export shim + `resolveProvider`; all class imports move to the service)
- Modify: `server/src/server.ts` (~line 65, after `await initDb(DB_PATH)`)
- Test: `server/src/__tests__/services/provider-registry.test.ts`

**Module structure (locked, no import cycle):** `provider-registry.ts` imports `OpenAICompatProvider` plus every dedicated provider class (the ~60 import lines currently at the top of `providers/index.ts`) and owns ALL of: `BUILTIN_PROVIDERS`, `ADAPTER_FACTORIES`, the fallback Map, `getProvider`/`hasProvider`/`getAllProviders`, and the seed/load functions. `providers/index.ts` keeps only `resolveProvider` + `CUSTOM_PROVIDER_TIMEOUT_MS` (it imports `OpenAICompatProvider` and `Platform` directly — `openai-compat.ts` never imports `index.ts`, so no cycle) and re-exports every other symbol from the service: `export { getProvider, hasProvider, getAllProviders, initProviderRegistry, rebuildProviderRegistry, seedBuiltinProviders, loadProviderRegistry, userPlatformsFromDb } from '../services/provider-registry.js';` — existing callers keep importing from `providers/index.js` unchanged.

**Interfaces (all in `provider-registry.ts` unless noted):**
- `BUILTIN_PROVIDERS: Array<{ platform: string; name: string; adapter: string; baseUrl?: string; options?: Record<string, unknown> }>` — every current `register(...)` call transcribed EXCEPT `custom` (lines 721–725 of index.ts). 35 `OpenAICompatProvider` entries → `adapter: 'openai_compat'`, `baseUrl` from opts, `options` = the remaining opts verbatim (`extraHeaders`, `validateUrl`, `timeoutMs`, `keyless`, `forceSingleToolCall`, `quotaProbe`). 69 dedicated entries → `adapter` = class-name slug (lowercase, e.g. `'google'`, `'cohere'`, `'aihorde'`, `'sail'`; the four `KeylessDecisionProvider` platforms `halx`/`aisense`/`classifierdev`/`tanod` use `'decision_only'`), no `baseUrl`/`options`.
- `ADAPTER_FACTORIES: Record<string, () => BaseProvider>` — keyed by platform, from the dedicated-class constructions in index.ts (Google: `() => new GoogleProvider({ timeoutMs: 60_000 })`; KeylessDecision: `() => new KeylessDecisionProvider('halx', 'HAL-X')`; Zhipu: `() => new ZhipuProvider({ timeoutMs: 60_000 })`; all others `() => new XProvider()`).
  - `seedBuiltinProviders(db: Db): void` — per builtin def: row missing → `INSERT (platform, name, adapter, base_url, options JSON, enabled=1, source='builtin', created_at, updated_at)`; row present with `modified_at IS NULL` → `UPDATE name/adapter/base_url/options` to def values, keep `enabled`, set `updated_at`; row with `modified_at` set → skip. `options` serialized with `JSON.stringify(def.options ?? null)`.
  - `loadProviderRegistry(db: Db): Map<string, BaseProvider>` — rows with `enabled = 1`; `adapter = 'openai_compat'` → `new OpenAICompatProvider({ platform: row.platform as Platform, name: row.name, baseUrl: row.base_url ?? '', ...parsedOptions })` where `parsedOptions` = `JSON.parse(row.options ?? '{}')` with try/catch → `{}` + `console.warn` on bad JSON; else → `ADAPTER_FACTORIES[row.platform]?.()` (missing factory → warn + skip; store nothing else — dedicated overrides are not applied, per Global Constraints).
  - `initProviderRegistry(db: Db): void` — `seedBuiltinProviders(db)` then `setProviderRegistry(loadProviderRegistry(db))` inside try/catch; on throw keep the fallback in place and `console.warn`.
  - `setProviderRegistry(map: Map<string, BaseProvider> | null): void` and `rebuildProviderRegistry(): void` (reloads from `getDb()`).
  - `userPlatformsFromDb(): string[]` — `SELECT platform FROM providers WHERE source = 'user'`.
  - Fallback: module-load builds `builtinFallbackMap: Map<string, BaseProvider>` from `ADAPTER_FACTORIES` + `OpenAICompatProvider` instances from `BUILTIN_PROVIDERS` (no DB access).
- Consumes: `providers/index.ts` public API stays identical (`getProvider/hasProvider/getAllProviders/resolveProvider` — the first three re-exported from the service), so no other file changes in this task.

- [ ] **Step 1: Write the failing tests** — `src/__tests__/services/provider-registry.test.ts` (mirror `catalog-sync.test.ts` DB setup: `initDb` + `runMigrationsSync` as that file does, or `:memory:` pattern):
  - *fresh seed:* `initProviderRegistry(db)` on empty DB → `SELECT COUNT(*) FROM providers WHERE source='builtin'` equals `BUILTIN_PROVIDERS.length`; `getProvider('groq')` defined with `platform === 'groq'`; `getProvider('custom')` defined (code fallback).
  - *enabled=0 excluded:* `UPDATE providers SET enabled=0 WHERE platform='groq'` + `rebuildProviderRegistry()` → `getProvider('groq') === undefined`, `hasProvider('groq') === false`.
  - *upgrade refresh:* set a builtin row to `base_url='http://stale'`, `modified_at=NULL`, `enabled=0`; run `seedBuiltinProviders(db)`; assert `base_url` back to the BUILTIN_PROVIDERS value AND `enabled=0` preserved.
  - *modified frozen:* same row but `modified_at = 123`; `seedBuiltinProviders` → `base_url` still `'http://stale'`.
  - *bad options JSON:* `UPDATE providers SET options='{not json' WHERE platform='kilo'` + `rebuildProviderRegistry()` → `getProvider('kilo')` still defined (default opts), no throw.
  - *zero-DB fallback:* fresh module state without `initProviderRegistry` → `getProvider('nvidia')` defined (fallback Map), `hasProvider('someuser')` false.
- [ ] **Step 2: Run to verify they fail** — `cd server && bun test src/__tests__/services/provider-registry.test.ts` (module doesn't exist yet).
- [ ] **Step 3: Implement `server/src/services/provider-registry.ts`** per the Module structure + Interfaces blocks: move the dedicated-class imports out of `providers/index.ts` into the service; define `ADAPTER_FACTORIES` (one factory per dedicated platform, `decision_only` factory per `KeylessDecisionProvider` platform), `BUILTIN_PROVIDERS` (35 OpenAICompat + 69 dedicated, no `custom`), `builtinFallbackMap` built at module load (OpenAICompat instances from `BUILTIN_PROVIDERS` + `ADAPTER_FACTORIES` + the `custom` placeholder instance), and `seedBuiltinProviders` / `loadProviderRegistry` / `initProviderRegistry` / `setProviderRegistry` / `rebuildProviderRegistry` / `userPlatformsFromDb` / `getProvider` / `hasProvider` / `getAllProviders`.
- [ ] **Step 4: Slim `providers/index.ts`** down to `resolveProvider` + `CUSTOM_PROVIDER_TIMEOUT_MS` + the re-export line; delete the moved imports and the `providers` Map + `register()`; keep the `custom` placeholder instance inside the service's fallback build instead.
- [ ] **Step 5: Boot wiring in `server.ts`** — after `await initDb(DB_PATH)` (~line 65): `import { initProviderRegistry } from './services/provider-registry.js'; initProviderRegistry(getDb());`. Do NOT wire into `app.ts` (test server) — tests use the fallback or call `initProviderRegistry` themselves.
- [ ] **Step 6: Run tests to verify they pass** — `cd server && bun test src/__tests__/services/provider-registry.test.ts` PASS; then `cd server && bun test src/__tests__/providers/` (and any `__tests__/routes` file calling `getProvider` without `initDb`) to confirm the ~50 zero-DB-fallback consumers still pass; finally `cd server && bunx tsc --noEmit`.
- [ ] **Step 7: Commit**

```bash
git add server/src/services/provider-registry.ts server/src/providers/index.ts server/src/server.ts server/src/__tests__/services/provider-registry.test.ts
git commit -m "feat(providers): table-driven provider registry with builtin seeding

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 3: `/api/providers` CRUD routes

**Files:**
- Create: `server/src/routes/bun/providers.ts`
- Modify: `server/src/server.ts` (dispatch `pathname.startsWith('/api/providers')` in the API-routes section, behind the existing `/api/*` session-auth gate, mirroring the `/api/keys` block) and `server/src/app.ts` (same dispatch line, after the `/api/platforms` line ~146)
- Test: `server/src/__tests__/routes/providers.test.ts`

**Interfaces:**
- Produces: `providersRoute(req: Request, url: URL): Promise<Response>` with:
  - `GET /api/providers` → `200` JSON array: `{ platform, name, adapter, baseUrl, options, enabled, source, modified }` (modified = `modified_at != null`) + `modelCount` (`SELECT COUNT(*) FROM models WHERE platform=? AND enabled=1`) + `keyCount` (`api_keys` count). Includes user rows and builtin rows.
  - `POST /api/providers` body `{ platform, name, baseUrl, options? }` → validation: `platform` matches `^[a-z0-9][a-z0-9-]*$` (else 400); conflicts with existing row, `'custom'`, or any builtin platform → 409; `name` non-empty, `baseUrl` `http(s)://` (else 400). Inserts `source='user'`, `adapter='openai_compat'`, `enabled=1`, timestamps → 201, then `rebuildProviderRegistry()`.
  - `PUT /api/providers/:platform` body `{ name?, baseUrl?, options?, enabled? }` → 404 unknown; writes `modified_at = now`; for `source='builtin'` the `adapter` field is ignored; rebuild → 200 `{ success: true }`.
  - `PUT /api/providers/:platform/reset` → builtin only (403 for user rows, 404 unknown): restore `name/base_url/options/adapter` from the `BUILTIN_PROVIDERS` def, clear `modified_at`, keep `enabled`; rebuild → 200.
  - `POST /api/providers/:platform/toggle` → flips `enabled`; rebuild → 200 `{ enabled }`.
  - `DELETE /api/providers/:platform` → user rows only (403 builtin, 404 unknown): delete row, rebuild, `200 { success: true, notice: 'Keys and models for this platform were kept; the platform is no longer routable.' }` — NO bulk-disable of `models`.
- Consumes: `userPlatformsFromDb`, `rebuildProviderRegistry`, `BUILTIN_PROVIDERS` (Task 2); `jsonResponse` from `lib/json.js`.

- [ ] **Step 1: Write the failing tests** — follow an existing `/api/keys`-style route test setup (createApp + `initDb` + auth token from `src/__tests__/helpers/auth.ts`, `rebuildProviderRegistry()` after writes so route handlers see fresh state):
  - unauthenticated `GET /api/providers` → 401/403 (whatever the auth gate returns for `/api/keys` in sibling tests — copy that expectation).
  - create `mypy` (valid) → 201; appears in GET with `source='user'`, `modified=false`; `hasProvider('mypy')` true.
  - `POST` with `platform: 'groq'` → 409; `platform: 'custom'` → 409; `platform: 'MyPy'` → 400; `baseUrl: 'ftp://x'` → 400.
  - `PUT /api/providers/groq` `{ name: 'Groq Renamed' }` → 200, `modified_at` set; `PUT /api/providers/groq/reset` → name back to builtin, `modified_at` null, `enabled` unchanged (flip it first to assert preservation); `PUT .../reset` on a user row → 403.
  - `DELETE` builtin → 403; `DELETE mypy` → 200 with `notice`; pre-insert a `models` row for `mypy` and assert its `enabled` column is still 1 after DELETE; `api_keys` row (if any) also intact.
  - `POST /api/providers/mypy/toggle` twice → `enabled` 0 then 1; while 0, `hasProvider('mypy')` false.
- [ ] **Step 2: Run to verify they fail** — `cd server && bun test src/__tests__/routes/providers.test.ts`.
- [ ] **Step 3: Implement `routes/bun/providers.ts`** + the two dispatch lines (server.ts, app.ts).
- [ ] **Step 4: Run tests to verify they pass** — the new file PASS + `cd server && bun test src/__tests__/routes/keys*` still green.
- [ ] **Step 5: Commit**

```bash
git add server/src/routes/bun/providers.ts server/src/server.ts server/src/app.ts server/src/__tests__/routes/providers.test.ts
git commit -m "feat(api): /api/providers CRUD for dynamic platform registry

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 4: dynamic platform enum in `keys.ts`

**Files:**
- Modify: `server/src/routes/bun/keys.ts` (lines ~19–46 static array, ~49 `addKeySchema`, ~160 `insertImportedKey` signature, ~1098 import-selected schema)
- Test: `server/src/__tests__/routes/keys-platform-enum.test.ts`

**Interfaces:**
- Consumes: `userPlatformsFromDb()` (Task 2).
- Produces (module-internal): `BUILTIN_KEYS_PLATFORMS` = the current 105-entry array as-is (keeps `sambanova`); `platformValues(): string[]` = `[...BUILTIN_KEYS_PLATFORMS, ...userPlatformsFromDb(), 'custom' with dedupe]` — wrap `userPlatformsFromDb()` in try/catch (pre-DB contexts return builtins only); `addKeySchema(platforms: string[])` factory instead of the module-level const; `insertImportedKey(platform: string, …)` widened.

- [ ] **Step 1: Write the failing tests:**
  - `POST /api/keys` `{ platform: 'groq', key: 'k' }` → not rejected on platform (whatever that endpoint's normal response is for an invalid key — assert the error is NOT a platform-enum invalid_value).
  - create user platform `mypy` via the Task-3 route (or direct `db.prepare` INSERT + `rebuildProviderRegistry()`), then `POST /api/keys { platform: 'mypy', key: 'k', label: 't' }` → no platform validation error.
  - `POST /api/keys { platform: 'nosuchplatform', key: 'k' }` → 400 with `invalid_value` mentioning allowed values (the dynamic list).
- [ ] **Step 2: Run to verify the mypy case fails** (static enum rejects it).
- [ ] **Step 3: Implement** — replace the two `z.enum(PLATFORMS)` call sites with `z.enum(platformValues())` built per request; verify zod v4 accepts a plain `string[]` (it does in v4; if `bunx tsc` complains, cast `platformValues() as [string, ...string[]]`).
- [ ] **Step 4: Run tests + `cd server && bunx tsc --noEmit`** — PASS; run the whole keys route test files to confirm builtin behavior unchanged.
- [ ] **Step 5: Commit**

```bash
git add server/src/routes/bun/keys.ts server/src/__tests__/routes/keys-platform-enum.test.ts
git commit -m "feat(keys): platform allowlist now includes user-defined providers

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 5: client `useProviders` hook + Keys-page dropdown merge

**Files:**
- Create: `client/src/hooks/use-providers.ts`
- Modify: `client/src/components/keys/add-key-form.tsx` (whichever file owns the provider `<select>` — grep for `LISTED_PLATFORMS` usage; likely `add-key-form` under `client/src/components/keys/`) and its `platform` state typing
- Test: `client` type-check + any component test touching the provider select

**Interfaces:**
- Produces:
  ```ts
  export interface ProviderRow {
    platform: string; name: string; adapter: string; baseUrl: string | null
    options: string | null; enabled: number; source: 'builtin' | 'user'
    modified: boolean; modelCount: number; keyCount: number
  }
  export function useProviders(): UseQueryResult<ProviderRow[]>
  ```
  (query key `['providers']`, `apiFetch<ProviderRow[]>('/api/providers')`).
- The add-key provider options become `[...LISTED_PLATFORMS, ...userOptions]` where `userOptions = (useProviders().data ?? []).filter(p => p.source === 'user' && p.enabled === 1).map(p => ({ value: p.platform, label: p.name, url: '' }))`; state/select value types widen `Platform` → `Platform | string` in the touched components only (the POST body sends a string; the server's dynamic enum validates it).

- [ ] **Step 1: Implement the hook** (no failing test possible for a query wrapper; verified by tsc + the next step).
- [ ] **Step 2: Merge user platforms into the add-key form dropdown** + widen types; no keyless/url metadata shown for user rows.
- [ ] **Step 3: Verify** — `cd client && bunx tsc --noEmit`; run `cd client && bun test` (or the specific component test that renders the form, if one exists).
- [ ] **Step 4: Commit**

```bash
git add client/src/hooks/use-providers.ts client/src/components/keys/
git commit -m "feat(keys-ui): show user-defined providers in the add-key picker

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 6: models-dev-sync state persistence

**Files:**
- Modify: `server/src/services/models-dev-sync.ts` (end of `runModelsDevSync`)
- Test: `server/src/__tests__/services/models-dev-sync.test.ts` (extend existing file — it already injects `fetchFeed`)

**Interfaces:**
- Produces settings keys (written via the `db` param, not `getDb()`, so tests with their own DB work): `models_dev_last_sync_ms` (string of `Date.now()`), `models_dev_last_error` (JSON `{ message, at }`; deleted on success), `models_dev_last_result` (JSON `{ fetched, added, updated, retired, skipped }`).
- Behavior: success path writes all three (error key deleted); null/fetch-failure path writes only `models_dev_last_error` (last sync time and result untouched — "last-good state kept").

- [ ] **Step 1: Extend the test file** — after `runModelsDevSync(db, fakeFeed)` success: `SELECT value FROM settings WHERE key='models_dev_last_sync_ms'` non-null and monotonic; `models_dev_last_result` parses to the result's counts; `models_dev_last_error` row absent. With a throwing `fetchFeed`: returns null, `models_dev_last_error` present with the message, `models_dev_last_sync_ms` equal to its prior value.
- [ ] **Step 2: Run to verify it fails**, then **Step 3: implement** two small local helpers in the file (`writeSetting(db, key, value)` upsert + `deleteSetting(db, key)`) called at both exits of `runModelsDevSync`.
- [ ] **Step 4: Run tests PASS** (`cd server && bun test src/__tests__/services/models-dev-sync.test.ts`), **Step 5: Commit**

```bash
git commit -am "feat(models-dev): persist last sync state into settings

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 7: rewrite `routes/bun/premium.ts`

**Files:**
- Modify: `server/src/routes/bun/premium.ts` (full rewrite of the 55-line stub)
- Test: `server/src/__tests__/routes/premium.test.ts`

**Interfaces:**
- Produces:
  - `GET /api/premium` → `200 { source: 'models.dev', active, syncIntervalMs, lastSyncMs: number|null, lastError: string|null, counts: { fetched, added, updated, retired } | null, modelCount }` — `active = process.env.MODELS_DEV_SYNC_DISABLED !== '1' && modelsDevSyncIntervalMs() > 0`; `syncIntervalMs = modelsDevSyncIntervalMs()`; settings read via `getSetting('models_dev_last_sync_ms' | 'models_dev_last_error' | 'models_dev_last_result')` (lastError stored as JSON, parse the string out; lastSyncMs `Number(row)` with NaN→null); `modelCount` = `SELECT COUNT(*) FROM models WHERE enabled = 1`.
  - `POST /api/premium/sync` → `const result = await runModelsDevSync(getDb()); result === null ? jsonResponse({ success: false, error: 'models.dev fetch failed; last-good state kept' }, 502) : jsonResponse({ success: true, ...result })` (same as the existing `/api/models/sync/models-dev` block in `models.ts`).
  - `POST /api/premium/key` → `jsonResponse({ success: false, message: 'License keys are no longer used; the catalog syncs from models.dev' }, 410)`.
  - `DELETE /api/premium/key` → delete settings rows `premium_key` and `premium_license_key` (legacy cleanup, idempotent) → `jsonResponse({ success: true })`.
  - `POST /api/premium/portal` → `jsonResponse({ success: false, message: 'No billing portal in this build' }, 410)`.

- [ ] **Step 1: Write the failing tests** — unauthenticated 401 (copy sibling route test); GET with seeded settings (write the three `models_dev_*` rows, set `MODELS_DEV_SYNC_INTERVAL_MS` via `process.env` in the test and restore after) asserts the exact shape; GET with no settings → `lastSyncMs: null`, `counts: null`, `modelCount` ≥ 0; `POST /key` → 410; `DELETE /key` with a pre-seeded `premium_key` row → row gone + `{ success: true }`, second call still 200; `POST /portal` → 410. For `POST /sync`: stub `globalThis.fetch` (save/restore) to return a minimal models.dev JSON matching `fetchModelsDev`'s parse shape → 200 + settings written; stub to throw → 502.
- [ ] **Step 2: Run to verify they fail** (current stub returns the old shape / 200).
- [ ] **Step 3: Rewrite `premium.ts`** per the interface.
- [ ] **Step 4: Run tests PASS** + `cd server && bunx tsc --noEmit`.
- [ ] **Step 5: Commit**

```bash
git add server/src/routes/bun/premium.ts server/src/__tests__/routes/premium.test.ts
git commit -m "feat(premium): models.dev catalog sync status; license endpoints 410

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 8: client PremiumPage rework + i18n

**Files:**
- Modify: `client/src/hooks/use-premium.ts` (replace shapes), `client/src/pages/PremiumPage.tsx` (drop license/portal/upsell blocks), `client/src/i18n/locales/en.json` + `zh-CN.json` (`premium.*`), `client/src/lib/api.test.ts` if it asserts the old `/api/premium` shape
- Test: `cd client && bunx tsc --noEmit` + `cd client && bun test`

**Interfaces:**
- Consumes: Task-7 GET shape, verbatim:
  ```ts
  export interface PremiumStatus {
    source: 'models.dev'
    active: boolean
    syncIntervalMs: number
    lastSyncMs: number | null
    lastError: string | null
    counts: { fetched: number; added: number; updated: number; retired: number } | null
    modelCount: number
  }
  ```
- `use-premium.ts`: delete `LicenseStatus`/`CatalogSyncState`/`hasKey`/`licensed`/`siteUrl`; `usePremium()` returns the query only (drop the `licensed` derived value — nothing else imports it; grep `licensed` in `client/src` to confirm).
- `PremiumPage.tsx`: delete the license section (form, activate/remove, plan badges, portal button), the key-input form, and the upsell section. Keep: `PageHeader` + "Check for updates" button (existing `syncNow` mutation now does real work). One status card showing: source (`models.dev`), active state dot (green `premium.syncActive` / muted `premium.syncDisabled`), last sync (`fmtWhen(lastSyncMs) ?? never`), counts summary row from `counts` (added/updated/retired; `null` → `common.never`-style placeholder), `modelCount`, `lastError` line when present.
- i18n: add `premium.source`, `premium.syncActive`, `premium.syncDisabled`, `premium.lastSync`, `premium.lastError`, `premium.modelCount`, `premium.countsAdded`, `premium.countsUpdated`, `premium.countsRetired` (en + zh-CN). Delete all `premium.*` keys no longer referenced after the rewrite (`premium.license`, `premium.planAnnual`, `premium.planLifetime`, `premium.planGeneric`, `premium.inactive`, `premium.expired`, `premium.renewsOn`, `premium.willNotRenew`, `premium.keyInactive`, `premium.manageSubscription`, `premium.removeKey`, `premium.manageHint`, `premium.openingPortal`, `premium.licenseKey`, `premium.activating`, `premium.activate`, `premium.keyHint`, `premium.recoverKey`, `premium.upsellTitle`, `premium.upsellDescription`, `premium.goPremium`, `premium.liveDescription`, `premium.snapshotDescription`, `premium.bundled`, `premium.liveFeed`, `premium.monthlySnapshot`, `premium.lastSyncProblem` — verify each with `grep -rn "premium\.<key>" client/src` and only delete zero-reference ones). Keep `premium.title`, `premium.description`, `premium.catalogFeed`, `premium.lastChecked`, `premium.checkForUpdates`, `premium.syncing`.
- [ ] **Step 1: Rewrite `use-premium.ts`** to the new shape; `bunx tsc --noEmit` will now flag `PremiumPage.tsx` — that's the failing state.
- [ ] **Step 2: Run `cd client && bunx tsc --noEmit`** — expect errors confined to `PremiumPage.tsx` + any `api.test.ts` assertions.
- [ ] **Step 3: Rewrite `PremiumPage.tsx`** per above; update `api.test.ts` assertions to the new shape.
- [ ] **Step 4: Update both locale files** (add + prune per the grep rule).
- [ ] **Step 5: Verify** — `cd client && bunx tsc --noEmit` clean; `cd client && bun test` PASS; grep confirms no `t('premium.…')` reference to a deleted key remains.
- [ ] **Step 6: Commit**

```bash
git add client/src/hooks/use-premium.ts client/src/pages/PremiumPage.tsx client/src/i18n/locales/en.json client/src/i18n/locales/zh-CN.json
git commit -m "feat(premium-ui): catalog sync status page, drop license key UI

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

(Include `client/src/lib/api.test.ts` in the `git add` if it changed.)

---

## Final verification (after all tasks)

- [ ] `cd server && bun test` — no NEW failures vs the session baseline (the 12 db-test failures are pre-existing; the wider-suite express-cleanup failures tracked separately).
- [ ] `cd server && bunx tsc --noEmit` and `cd client && bunx tsc --noEmit` clean.
- [ ] Manual smoke: `cd server && NODE_ENV=development bun -e "import('./src/server.js')"` is NOT the path — instead `bun run dev` with no `data/` dir: boots, `[db] no initialised database found — applying migrations`, `providers` table seeded, `GET /api/providers` returns builtins; `POST` a user platform, add a key for it through `/api/keys`; `POST /api/premium/sync` populates models; dashboard PremiumPage renders the status card with no license input.
