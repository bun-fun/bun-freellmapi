import crypto from 'crypto';
import { getDb } from '../db/index.js';
import { jsonResponse } from './json.js';
import { resolveAuth, type ResolvedAuth } from './system-prompt.js';

export interface AuthUser {
  id: number;
  username: string;
}

type AuthSuccess = { ok: true; user: AuthUser };
type AuthFailure = { ok: false; response: Response };
export type AuthResult = AuthSuccess | AuthFailure;

export function authenticateRequest(req: Request): AuthResult {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, response: jsonResponse({ error: { message: 'Authentication required' } }, 401) };
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return { ok: false, response: jsonResponse({ error: { message: 'Authentication required' } }, 401) };
  }

  const db = getDb();
  // sessions may have either the baseline columns (token / expires_at) or the
  // migration columns (token_hash / expires_at_ms) — query whichever exists.
  const colInfo = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  const hasTokenHash = colInfo.some(c => c.name === 'token_hash');
  if (hasTokenHash) {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const session = db.prepare(`
      SELECT s.user_id, u.email AS username FROM sessions s
      JOIN users u ON s.user_id = u.id
      WHERE s.token_hash = ? AND s.expires_at_ms > ?
    `).get(hash, Date.now()) as { user_id: number; username: string } | undefined;
    if (!session) {
      return { ok: false, response: jsonResponse({ error: { message: 'Invalid or expired session' } }, 401) };
    }
    return { ok: true, user: { id: session.user_id, username: session.username } };
  }
  const session = db.prepare(`
    SELECT s.user_id, u.username FROM sessions s
    JOIN users u ON s.user_id = u.id
    WHERE s.token = ? AND s.expires_at > datetime('now')
  `).get(token) as { user_id: number; username: string } | undefined;

  if (!session) {
    return { ok: false, response: jsonResponse({ error: { message: 'Invalid or expired session' } }, 401) };
  }

  return { ok: true, user: { id: session.user_id, username: session.username } };
}

// ── Inference credentials (/v1 surfaces) ────────────────────────────────────
//
// The unified key or a client-profile key, accepted from any of the headers
// OpenAI, Anthropic and Gemini clients send. Kept separate from the dashboard
// session above: a session cookie never opens /v1, and a profile key never
// opens /api.

/** Extract the caller's inference token from the standard client headers. */
export function extractApiToken(req: Request): string | undefined {
  const bearer = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
  if (bearer) return bearer;
  const apiKey = req.headers.get('x-api-key')?.trim();
  if (apiKey) return apiKey;
  return req.headers.get('x-goog-api-key')?.trim() || undefined;
}

/** Resolve the caller's inference credential, or null when the request must be
 *  answered with a 401. */
export function requireInferenceAuth(req: Request): ResolvedAuth | null {
  return resolveAuth(extractApiToken(req));
}
