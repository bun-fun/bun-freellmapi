/**
 * Generate the consolidated SQLite schema + seed data for the PHP backend by
 * running the real TypeScript migrations against a throwaway database.
 * Output: php/src/db/schema.sql and php/src/db/seed.sql
 */
import { initDb } from '../src/db/index.js';
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const schemaPath = path.resolve(root, 'php/src/db/schema.sql');
const seedPath = path.resolve(root, 'php/src/db/seed.sql');

const db = initDb(':memory:');

const objects = db
  .prepare(
    `SELECT type, name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
     ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, name`,
  )
  .all() as { type: string; name: string; sql: string }[];

const header = `-- FreeLLMAPI SQLite schema (consolidated).
-- Generated from server/src/db/migrations via server/scripts/dump-schema.ts.
-- This is the exact schema the TypeScript backend creates, so the PHP backend
-- and the Bun server can share the same database file interchangeably.
PRAGMA foreign_keys = ON;

`;
fs.writeFileSync(schemaPath, header + objects.map(o => o.sql.trim() + ';').join('\n\n') + '\n', 'utf8');

function dumpTable(table: string): string[] {
  const rows = db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  const out: string[] = [];
  for (const row of rows) {
    const cols = Object.keys(row);
    const placeholders = cols.map(() => '?').join(', ');
    const stmt = db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`);
    // Format literal SQL for portability (no parameter binding needed in .sql).
    const values = cols.map(c => sqlLiteral(row[c])).join(', ');
    void stmt;
    out.push(`INSERT OR IGNORE INTO ${table} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${values});`);
  }
  return out;
}

function sqlLiteral(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return v.toString();
  return `'${String(v).replace(/'/g, "''")}'`;
}

const seedHeader = `-- FreeLLMAPI default seed data (catalog models, fallback chain, default profile).
-- Generated from a freshly-migrated database. Idempotent: safe to re-run.
-- The unified API key and encryption key are generated per-install by the PHP
-- bootstrap, so they are intentionally NOT part of this file.

`;

const tables = ['models', 'fallback_config', 'profiles', 'profile_models', 'media_models', 'embedding_models', 'migrations'];
const seedLines: string[] = [];
for (const t of tables) {
  seedLines.push(...dumpTable(t));
}

// Static settings only (skip per-install secrets / runtime state).
const settingRows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
for (const s of settingRows) {
  if (['unified_api_key', 'encryption_key', 'active_profile_id', 'keyless_defaults'].includes(s.key)) continue;
  seedLines.push(
    `INSERT OR IGNORE INTO settings ("key", "value") VALUES (${sqlLiteral(s.key)}, ${sqlLiteral(s.value)});`,
  );
}

fs.writeFileSync(seedPath, seedHeader + seedLines.join('\n') + '\n', 'utf8');
console.log(`Wrote schema (${objects.length} objects) and seed (${seedLines.length} rows)`);
console.log('settings keys:', settingRows.map(s => s.key).join(', '));
db.close?.();
