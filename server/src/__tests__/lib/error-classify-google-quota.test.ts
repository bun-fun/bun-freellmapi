// Regression: the exact upstream error shapes that used to surface as a
// broken SSE stream / Bun error-handler dump (the old Bun chat loop consumed
// the generator only after committing the 200, and its trimmed isRetryableError
// ignored err.status and 404). The Bun routes now use lib/error-classify's
// isRetryableError, which must recognize these shapes so the fallback loop
// degrades instead of erroring out.
import { describe, expect, it } from 'vitest';
import { isRetryableError } from '../../lib/error-classify.js';

function googleHttpError(status: number, message: string): Error & { status: number; retryAfterMs?: number } {
  const err = new Error(message) as Error & { status: number; retryAfterMs?: number };
  err.status = status;
  return err;
}

const GOOGLE_429 = [
  'Google API error 429: You exceeded your current quota, please check your plan and billing details.',
  'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-3.1-pro',
  'Please retry in 34 secs.',
].join('\n');

const GOOGLE_404 = 'Google API error 404: models/gemini-3.1-pro is not found.';

describe('isRetryableError for google quota/404 (bun proxy degradation regression)', () => {
  it('treats the google 429 quota body as retryable from its message text alone', () => {
    expect(isRetryableError(new Error(GOOGLE_429))).toBe(true);
  });

  it('treats a google 429 as retryable from the providerHttpError status even with an empty message', () => {
    expect(isRetryableError(googleHttpError(429, ''))).toBe(true);
  });

  it('treats the full providerHttpError shape (status + retryAfterMs) as retryable', () => {
    const err = googleHttpError(429, GOOGLE_429);
    err.retryAfterMs = 34000;
    expect(isRetryableError(err)).toBe(true);
  });

  it('treats a google 404 (model retired upstream) as retryable so routing rotates', () => {
    expect(isRetryableError(googleHttpError(404, GOOGLE_404))).toBe(true);
    expect(isRetryableError(new Error(GOOGLE_404))).toBe(true);
  });

  it('still rejects terminal client/auth errors (no spurious fallback)', () => {
    expect(isRetryableError(googleHttpError(401, 'Google API error 401: API key not valid'))).toBe(false);
    expect(isRetryableError(googleHttpError(400, 'Bad Request'))).toBe(false);
  });
});