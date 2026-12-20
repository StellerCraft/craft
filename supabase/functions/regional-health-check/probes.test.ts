import { describe, it, expect, vi } from 'vitest';
import { probeDatabase, probeAuth } from './probes.ts';

const BASE_URL = 'https://eu-west.example.supabase.co';

describe('probeDatabase', () => {
  it('returns true when the query succeeds without error', async () => {
    await expect(probeDatabase(async () => ({ error: null }))).resolves.toBe(true);
  });

  it('returns false when the query returns an error (denied or malformed response)', async () => {
    await expect(
      probeDatabase(async () => ({ error: { message: 'permission denied' } })),
    ).resolves.toBe(false);
  });

  it('returns false instead of throwing when the query rejects', async () => {
    await expect(
      probeDatabase(async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).resolves.toBe(false);
  });

  it('returns false when the query throws synchronously during client construction', async () => {
    await expect(
      probeDatabase(() => {
        throw new Error('missing config');
      }),
    ).resolves.toBe(false);
  });
});

describe('probeAuth', () => {
  it('returns true for a 2xx response and targets /auth/v1/health', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    await expect(probeAuth(BASE_URL, fetchImpl as unknown as typeof fetch)).resolves.toBe(true);
    expect(fetchImpl.mock.calls[0][0]).toBe(`${BASE_URL}/auth/v1/health`);
  });

  it('returns false for non-2xx responses (500, 503)', async () => {
    for (const status of [500, 503]) {
      const fetchImpl = async () => new Response('', { status });
      await expect(probeAuth(BASE_URL, fetchImpl)).resolves.toBe(false);
    }
  });

  it('returns false on network failure (DNS, connection reset)', async () => {
    const fetchImpl = async () => {
      throw new TypeError('getaddrinfo ENOTFOUND');
    };
    await expect(probeAuth(BASE_URL, fetchImpl)).resolves.toBe(false);
  });

  it('returns false when the probe times out', async () => {
    const hungFetch = (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted', 'AbortError')),
        );
      });
    const start = Date.now();
    await expect(probeAuth(BASE_URL, hungFetch as unknown as typeof fetch, 50)).resolves.toBe(false);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('partial probe failure', () => {
  it('a thrown DB probe does not prevent the auth probe from running', async () => {
    const authFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    const dbHealthy = await probeDatabase(async () => {
      throw new Error('boom');
    });
    const authHealthy = await probeAuth(BASE_URL, authFetch as unknown as typeof fetch);

    expect(dbHealthy).toBe(false);
    expect(authHealthy).toBe(true);
    expect(authFetch).toHaveBeenCalledTimes(1);
  });
});
