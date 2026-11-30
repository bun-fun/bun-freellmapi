import { Database } from 'bun:sqlite';
import type { Db, DbFactory, DbStatement } from './types.js';

type BunStatement = {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
};

function toSafeInteger(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`SQLite ${label} outside JavaScript's safe range: ${String(value)}`);
  }
  return n;
}

/**
 * `bun:sqlite` adapter: the primary database driver on every platform that runs
 * under Bun, replacing the previous better-sqlite3 dependency. It exposes the
 * small synchronous `Db` contract the server uses and tracks the file metadata
 * in the factory closure, because `bun:sqlite` does not expose it on the
 * connection instance — the `Db.name`/`Db.memory` pair is what lib/crypto.ts
 * and the dev encryption-key file rely on.
 */
export const bunSqliteFactory: DbFactory = (resolvedPath) => {
  const raw = new Database(resolvedPath);
  let savepointSequence = 0;

  const wrapStatement = (stmt: BunStatement): DbStatement => ({
    get: (...params) => stmt.get(...params),
    all: (...params) => stmt.all(...params),
    run: (...params) => {
      const result = stmt.run(...params) as { changes: unknown; lastInsertRowid: unknown };
      return {
        changes: toSafeInteger(result.changes, 'changes'),
        lastInsertRowid: toSafeInteger(result.lastInsertRowid, 'lastInsertRowid'),
      };
    },
  });

  const database: Db = {
    name: resolvedPath,
    memory: resolvedPath === ':memory:',
    prepare: (sql) => wrapStatement(raw.prepare(sql) as unknown as BunStatement),
    exec: (sql) => raw.exec(sql),
    // bun:sqlite has no pragma() method: set-requests run as statements,
    // read-requests return a single row object. busy_timeout is spelled
    // "timeout" when read back, so map it so callers see the key they set.
    pragma: (source) => {
      const trimmed = source.trim();
      if (/=[^=]/.test(trimmed)) {
        raw.exec(`PRAGMA ${trimmed}`);
        return null;
      }
      const row = (raw.query(`PRAGMA ${trimmed}`) as unknown as BunStatement).get() as
        | Record<string, unknown>
        | null;
      if (row === null) return null;
      if ('timeout' in row) return { busy_timeout: row.timeout };
      return row;
    },
    close: () => raw.close(),
    // Nested transactions map to savepoints, matching the node-sqlite adapter.
    transaction: <F extends (...args: any[]) => unknown>(fn: F): F => {
      const wrapped = function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
        const outermost = !raw.inTransaction;
        const savepoint = `freellmapi_tx_${++savepointSequence}`;

        raw.exec(outermost ? 'BEGIN' : `SAVEPOINT ${savepoint}`);

        try {
          const result = fn.apply(this, args) as ReturnType<F>;
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            throw new Error('SQLite transaction callbacks must be synchronous');
          }
          raw.exec(outermost ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          try {
            if (outermost) {
              raw.exec('ROLLBACK');
            } else {
              raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
              raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
            }
          } catch {
            // Preserve the original callback/commit error.
          }
          throw error;
        }
      };
      return wrapped as F;
    },
  };

  return database;
};
