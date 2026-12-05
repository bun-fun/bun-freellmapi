// Migration: profile_models.disabled_by_retirement
//
// DOWN: reversible (DROP COLUMN)
//
// Model retirement switches a chain row off when its upstream model disappears,
// and the dashboard has to tell "the operator switched this off" apart from "the
// catalog took the model away": only the latter may be switched back on
// automatically when the model returns. Without the mark, lifting a retirement
// cannot re-enable anything it switched off.
//
// Guarded like every other column add: catalog-sync re-runs migrations over a
// live schema, so ALTERs must be idempotent.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'profile_models', 'disabled_by_retirement')) {
    db.prepare('ALTER TABLE profile_models ADD COLUMN disabled_by_retirement INTEGER NOT NULL DEFAULT 0').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'profile_models', 'disabled_by_retirement')) {
    db.prepare('ALTER TABLE profile_models DROP COLUMN disabled_by_retirement').run();
  }
}