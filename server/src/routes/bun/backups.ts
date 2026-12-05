import fs from 'node:fs';
import { z } from 'zod';
import { getDb } from '../../db/index.js';
import { jsonResponse } from '../../lib/json.js';
import {
  assertBackupPathAllowed,
  createBackup,
  deleteBackup,
  getBackupFile,
  listBackups,
  listTables,
  readBackupSchedule,
  restoreBackup,
  writeBackupSchedule,
  type BackupSchedule,
} from '../../services/backups.js';

// Backup management for the dashboard's Keys → Backups panel: dump, restore,
// download and delete SQL snapshots, plus the nightly schedule. The dumps
// deliberately exclude accounts/sessions/URL tokens (see services/backups.ts)
// — a restore must never overwrite the operator's own login.

const createSchema = z.object({
  tables: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
}).strict();

const scheduleSchema = z.object({
  enabled: z.boolean(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:mm'),
  intervalDays: z.number().int().min(1).max(365),
  backupPath: z.string().max(2000),
}).strict();

function parseSchedule(body: unknown): { schedule?: BackupSchedule; error?: string } {
  const parsed = scheduleSchema.safeParse(body);
  if (!parsed.success) {
    return { error: parsed.error.issues.map(e => e.message).join(', ') };
  }
  return { schedule: { ...parsed.data, backupPath: parsed.data.backupPath.trim() } };
}

/** Route params are strings; only a bare run of digits is a backup id. A
 *  permissive parseInt would accept "12/../../etc" and quietly read 12. */
function parseId(raw: string | undefined): number | null {
  const value = String(raw ?? '');
  if (!/^\d+$/.test(value)) return null;
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) ? id : null;
}

function fail(err: unknown, fallbackStatus: number, fallbackMessage: string): Response {
  const status = (err as { status?: number }).status ?? fallbackStatus;
  return jsonResponse(
    { error: { message: err instanceof Error ? err.message : fallbackMessage } },
    status >= 400 && status < 600 ? status : fallbackStatus,
  );
}

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text().catch(() => '');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function backupsRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;
  const method = req.method;

  if (path === '/api/backups/tables' && method === 'GET') {
    return jsonResponse({ tables: listTables(getDb()) });
  }

  if (path === '/api/backups/schedule' && method === 'GET') {
    return jsonResponse({ schedule: readBackupSchedule() });
  }

  if (path === '/api/backups/schedule' && method === 'PUT') {
    const body = await readJson(req);
    if (body === undefined) {
      return jsonResponse({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, 400);
    }
    const { schedule, error } = parseSchedule(body);
    if (error || !schedule) {
      return jsonResponse({ error: { message: error ?? 'Invalid schedule' } }, 400);
    }
    try {
      // Reject a directory the writer would refuse later, while the operator is
      // still looking at the field they typed it into.
      assertBackupPathAllowed(getDb(), schedule.backupPath);
    } catch (err) {
      return fail(err, 400, 'Invalid backup path');
    }
    return jsonResponse({ schedule: writeBackupSchedule(schedule) });
  }

  if (path === '/api/backups' && method === 'GET') {
    const page = Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1;
    const pageSize = Number.parseInt(url.searchParams.get('pageSize') ?? '20', 10) || 20;
    return jsonResponse(listBackups(getDb(), { page, pageSize }));
  }

  if (path === '/api/backups' && method === 'POST') {
    const body = await readJson(req);
    if (body === undefined) {
      return jsonResponse({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, 400);
    }
    const parsed = createSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return jsonResponse({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } }, 400);
    }
    try {
      const backup = createBackup(getDb(), { tables: parsed.data.tables ?? [], source: 'manual' });
      return jsonResponse({ backup }, 201);
    } catch (err) {
      return fail(err, 500, 'Backup failed');
    }
  }

  const downloadMatch = path.match(/^\/api\/backups\/([^/]+)\/download$/);
  if (downloadMatch && method === 'GET') {
    const id = parseId(downloadMatch[1]);
    if (id === null) return jsonResponse({ error: { message: 'Invalid backup ID' } }, 400);
    try {
      const file = getBackupFile(getDb(), id);
      return new Response(fs.readFileSync(file.path), {
        status: 200,
        headers: {
          'Content-Type': 'application/sql',
          'Content-Disposition': `attachment; filename="${file.filename.replace(/["\\]/g, '_')}"`,
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      return fail(err, 404, 'Download failed');
    }
  }

  const restoreMatch = path.match(/^\/api\/backups\/([^/]+)\/restore$/);
  if (restoreMatch && method === 'POST') {
    const id = parseId(restoreMatch[1]);
    if (id === null) return jsonResponse({ error: { message: 'Invalid backup ID' } }, 400);
    try {
      const { backup, snapshot } = restoreBackup(getDb(), id);
      return jsonResponse({ success: true, backup, snapshot });
    } catch (err) {
      return fail(err, 400, 'Restore failed');
    }
  }

  const deleteMatch = path.match(/^\/api\/backups\/([^/]+)$/);
  if (deleteMatch && method === 'DELETE') {
    const id = parseId(deleteMatch[1]);
    if (id === null) return jsonResponse({ error: { message: 'Invalid backup ID' } }, 400);
    try {
      deleteBackup(getDb(), id);
      return jsonResponse({ success: true });
    } catch (err) {
      return fail(err, 400, 'Delete failed');
    }
  }

  return jsonResponse({ error: { message: 'Not Found' } }, 404);
}
