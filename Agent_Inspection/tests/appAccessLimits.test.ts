import { describe, expect, it } from 'vitest';
import { RequestLimiter } from '../daemon/architecture/appAccess.ts';
import { LibraryInputError, RequestError } from '../daemon/library/types.ts';

describe('RequestLimiter', () => {
  it('refuses calls over the per-minute limit, separately per key, until the minute passes', () => {
    let now = 1_000; const limiter = new RequestLimiter(2, () => now);
    limiter.take('a'); limiter.take('a');
    let error: unknown; try { limiter.take('a'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LibraryInputError); expect(error).toMatchObject({ status: 429, retryAfterSeconds: 60 } satisfies Partial<RequestError>);
    expect(() => limiter.take('b')).not.toThrow();
    now += 60_000; expect(() => limiter.take('a')).not.toThrow();
  });
});
