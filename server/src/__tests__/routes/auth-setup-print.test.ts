import { describe, it, expect, beforeAll } from 'vitest';
import { authRoute } from '../../routes/bun/auth.js';
import { initDb } from '../../db/index.js';

describe('setup prints the new account credentials', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('returns 201 and prints username and password to the console', async () => {
    const realLog = console.log;
    const lines: string[] = [];
    console.log = (...args: any[]) => {
      lines.push(args.map((a) => String(a)).join(' '));
      realLog(...args);
    };

    const req = new Request('http://localhost/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'supersecret' }),
    });
    const res = await authRoute(req, new URL(req.url!));
    expect(res.status).toBe(201);

    console.log = realLog;
    const captured = lines.join('\n');
    expect(captured).toContain('Username: admin@example.com');
    expect(captured).toContain('Password: supersecret');
  });
});
