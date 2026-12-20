import { describe, expect, it } from 'vitest';
import { createRefreshCoalescer, isRefreshTokenRejection } from './refresh-coalescing.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('isRefreshTokenRejection', () => {
  it('treats provider token rejections as authoritative', () => {
    expect(isRefreshTokenRejection('Invalid Refresh Token: Refresh Token Not Found')).toBe(true);
    expect(isRefreshTokenRejection('Invalid Refresh Token: Already Used')).toBe(true);
    expect(isRefreshTokenRejection('Refresh Token Already Used')).toBe(true);
    expect(isRefreshTokenRejection('Token expired')).toBe(true);
  });

  it('does not treat transport or region errors as rejections', () => {
    expect(isRefreshTokenRejection('fetch failed: connection reset')).toBe(false);
    expect(isRefreshTokenRejection('Error: 503 Service Unavailable')).toBe(false);
  });

  it('handles empty and malformed input', () => {
    expect(isRefreshTokenRejection(undefined)).toBe(false);
    expect(isRefreshTokenRejection('')).toBe(false);
  });
});

describe('createRefreshCoalescer', () => {
  it('runs the task once for concurrent callers with the same key', async () => {
    const coalescer = createRefreshCoalescer();
    const gate = deferred<string>();
    let calls = 0;
    const task = () => {
      calls += 1;
      return gate.promise;
    };

    const first = coalescer.run('refresh_a', task);
    const second = coalescer.run('refresh_a', task);
    expect(coalescer.inFlightCount).toBe(1);

    gate.resolve('session');
    await expect(Promise.all([first, second])).resolves.toEqual(['session', 'session']);
    expect(calls).toBe(1);
  });

  it('shares the failure result with every concurrent caller', async () => {
    const coalescer = createRefreshCoalescer();
    const gate = deferred<string>();

    const first = coalescer.run('refresh_a', () => gate.promise);
    const second = coalescer.run('refresh_a', () => gate.promise);

    gate.reject(new Error('timeout'));
    await expect(first).rejects.toThrow('timeout');
    await expect(second).rejects.toThrow('timeout');
  });

  it('runs separate tasks for different tokens concurrently', async () => {
    const coalescer = createRefreshCoalescer();
    const gateA = deferred<string>();
    const gateB = deferred<string>();

    const a = coalescer.run('refresh_a', () => gateA.promise);
    const b = coalescer.run('refresh_b', () => gateB.promise);
    expect(coalescer.inFlightCount).toBe(2);

    gateB.resolve('b');
    gateA.resolve('a');
    await expect(Promise.all([a, b])).resolves.toEqual(['a', 'b']);
  });

  it('starts a fresh task after the previous one settles', async () => {
    const coalescer = createRefreshCoalescer();
    let calls = 0;
    const task = async () => {
      calls += 1;
      return calls;
    };

    await expect(coalescer.run('refresh_a', task)).resolves.toBe(1);
    expect(coalescer.inFlightCount).toBe(0);
    await expect(coalescer.run('refresh_a', task)).resolves.toBe(2);
  });

  it('clears the entry after a rejected task so retries are not stuck', async () => {
    const coalescer = createRefreshCoalescer();

    await expect(
      coalescer.run('refresh_a', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(coalescer.inFlightCount).toBe(0);

    await expect(coalescer.run('refresh_a', async () => 'ok')).resolves.toBe('ok');
  });
});
