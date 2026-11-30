import { getDb } from '../../db/index.js';
import { jsonResponse, parseJson } from '../../lib/json.js';
import { authenticateRequest } from '../../lib/auth.js';
import crypto from 'crypto';
import { hashPassword, verifyPassword } from '../../lib/password.js';

export async function authRoute(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  // GET /api/auth/status — check if setup is needed and if caller is authenticated
  if (path === '/api/auth/status' && req.method === 'GET') {
    const db = getDb();
    const userCount = db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number };
    const needsSetup = userCount.cnt === 0;

    let authenticated = false;
    let email: string | null = null;

    const authHeader = req.headers.get('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        // Use the same lookup as lib/auth.ts — hash the raw token and match
        // against token_hash with expires_at_ms guard.
        const hash = crypto.createHash('sha256').update(token).digest('hex');
        const session = db.prepare(`
          SELECT u.email AS username FROM sessions s
          JOIN users u ON s.user_id = u.id
          WHERE s.token_hash = ? AND s.expires_at_ms > ?
        `).get(hash, Date.now()) as { username: string } | undefined;
        if (session) {
          authenticated = true;
          email = session.username;
        }
      }
    }

    return jsonResponse({ needsSetup, authenticated, email });
  }

  // POST /api/auth/login — accepts { email, password } or { username, password }.
  // The dashboard has always posted a `username` field and the bootstrap banner
  // prints "Username: admin", while fresh installs store the account as the
  // email admin@example.com — so a bare name resolves against that address.
  if (path === '/api/auth/login' && req.method === 'POST') {
    try {
      const body = await parseJson(req);
      const identifier = typeof body.email === 'string' && body.email.trim()
        ? body.email.trim()
        : typeof body.username === 'string' ? body.username.trim() : '';
      const { password } = body;

      if (!identifier || !password) {
        return jsonResponse({ error: { message: 'Email and password required' } }, 400);
      }

      const db = getDb();
      const lookup = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?');
      let user = lookup.get(identifier) as any;
      if (!user && !identifier.includes('@')) {
        // "admin" → the auto-provisioned admin@example.com row. Exact matches
        // (legacy rows migrated with the old username as their email) win first.
        user = lookup.get(`${identifier.toLowerCase()}@example.com`) as any;
      }

      if (!user || !verifyPassword(password, user.password_hash)) {
        return jsonResponse({ error: { message: 'Invalid email or password', type: 'authentication_error' } }, 401);
      }

      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAtMs = Date.now() + 7 * 24 * 60 * 60 * 1000;

      db.prepare('INSERT INTO sessions (user_id, token_hash, expires_at_ms, created_at) VALUES (?, ?, ?, ?)').run(
        user.id, tokenHash, expiresAtMs, new Date().toISOString()
      );

      // `user` mirrors /api/auth/me's shape — the client stores it verbatim.
      return jsonResponse({
        token: rawToken,
        email: user.email,
        user: { id: user.id, username: user.email },
      });
    } catch (err: any) {
      return jsonResponse({ error: { message: err.message } }, 400);
    }
  }

  // POST /api/auth/setup — first-run account creation
  if (path === '/api/auth/setup' && req.method === 'POST') {
    try {
      const db = getDb();
      const userCount = db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number };
      if (userCount.cnt > 0) {
        return jsonResponse({ error: { message: 'Setup already completed. Use login instead.', type: 'setup_complete' } }, 409);
      }

      const body = await parseJson(req);
      const { email, password } = body;

      if (!email || !password) {
        return jsonResponse({ error: { message: 'Email and password required' } }, 400);
      }

      if (password.length < 8) {
        return jsonResponse({ error: { message: 'Password must be at least 8 characters' } }, 400);
      }

      db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run(email, hashPassword(password));

      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAtMs = Date.now() + 7 * 24 * 60 * 60 * 1000;
      const userRow = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
      db.prepare('INSERT INTO sessions (user_id, token_hash, expires_at_ms, created_at) VALUES (?, ?, ?, ?)').run(
        userRow.id, tokenHash, expiresAtMs, new Date().toISOString()
      );

      // First-run setup is the only way this endpoint answers — the users table
      // is empty — so this is the single dashboard account. Print its credentials
      // to the console so the operator can find them, because the dashboard sends
      // no other notification for a first account created from another machine.
      // The password is printable once, while the call still has it in plaintext.
      // "Username" is no longer case-insensitive on the login form, so spell this
      // row's address exactly as it appears here.
      console.log(`\n  Dashboard account created:`);
      console.log(`  Username: ${email}`);
      console.log(`  Password: ${password}`);
      console.log(`  Log in at ${req.headers.get('host') ?? 'localhost:3001'}\n`);

      return jsonResponse({ token: rawToken, email }, 201);
    } catch (err: any) {
      return jsonResponse({ error: { message: err.message } }, 400);
    }
  }

  // GET /api/auth/me
  if (path === '/api/auth/me' && req.method === 'GET') {
    const auth = authenticateRequest(req);
    if (!auth.ok) return auth.response;
    return jsonResponse({ user: auth.user, email: auth.user.username });
  }

  // POST /api/auth/logout
  if (path === '/api/auth/logout' && req.method === 'POST') {
    const authHeader = req.headers.get('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        const db = getDb();
        const hash = crypto.createHash('sha256').update(token).digest('hex');
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
      }
    }
    return jsonResponse({ success: true });
  }

  // POST /api/auth/change-password
  if (path === '/api/auth/change-password' && req.method === 'POST') {
    const auth = authenticateRequest(req);
    if (!auth.ok) return auth.response;

    try {
      const body = await parseJson(req);
      const { currentPassword, newPassword } = body;

      if (!currentPassword || !newPassword) {
        return jsonResponse({ error: { message: 'Current password and new password required' } }, 400);
      }

      if (newPassword.length < 8) {
        return jsonResponse({ error: { message: 'New password must be at least 8 characters' } }, 400);
      }

      const db = getDb();
      const user = db.prepare('SELECT id, password_hash FROM users WHERE id = ?').get(auth.user.id) as any;

      if (!verifyPassword(currentPassword, user.password_hash)) {
        return jsonResponse({ error: { message: 'Current password is incorrect', type: 'invalid_password' } }, 403);
      }

      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), auth.user.id);

      // Invalidate all other sessions (keep the current one)
      const authHeader = req.headers.get('Authorization');
      const currentToken = authHeader!.slice(7).trim();
      const currentHash = crypto.createHash('sha256').update(currentToken).digest('hex');
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(auth.user.id, currentHash);

      return jsonResponse({ success: true });
    } catch (err: any) {
      return jsonResponse({ error: { message: err.message } }, 400);
    }
  }

  // POST /api/auth/forgot-password — generate reset code (stub)
  if (path === '/api/auth/forgot-password' && req.method === 'POST') {
    // The Bun fork uses auto-generated admin credentials; password reset
    // is via ADMIN_PASSWORD env var. Return success to avoid leaking info.
    return jsonResponse({ success: true });
  }

  // POST /api/auth/reset-password — reset with code (stub)
  if (path === '/api/auth/reset-password' && req.method === 'POST') {
    return jsonResponse({ error: { message: 'Password reset is not supported. Set ADMIN_PASSWORD env var and restart.' } }, 400);
  }

  // POST /api/auth/change-email — change email/username
  if (path === '/api/auth/change-email' && req.method === 'POST') {
    const auth = authenticateRequest(req);
    if (!auth.ok) return auth.response;

    try {
      const body = await parseJson(req);
      const { newEmail } = body;

      if (!newEmail) {
        return jsonResponse({ error: { message: 'New email required' } }, 400);
      }

      const db = getDb();
      // Check if email is already taken
      const existing = db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(newEmail, auth.user.id);
      if (existing) {
        return jsonResponse({ error: { message: 'Email is already taken', type: 'email_taken' } }, 409);
      }

      db.prepare('UPDATE users SET email = ? WHERE id = ?').run(newEmail, auth.user.id);
      return jsonResponse({ success: true, email: newEmail });
    } catch (err: any) {
      return jsonResponse({ error: { message: err.message } }, 400);
    }
  }

  return new Response('Not Found', { status: 404 });
}
