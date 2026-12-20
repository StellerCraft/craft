import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  isRegionHealthyInBody,
  probeRegionHealth,
  resolveProbeTimeoutMs,
} from './region-probe.ts';

const HEALTH_URL = 'https://us-east.functions.supabase.co/functions/v1/regional-health-check';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('probeRegionHealth', () => {
  it('asks only about the probed region', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ healthyRegions: ['eu-west'] }));

    await probeRegionHealth('eu-west', HEALTH_URL, 2000, fetchMock as unknown as typeof fetch);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${HEALTH_URL}?region=eu-west`);
    expect(init.method).toBe('GET');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('reports healthy when the region is listed in healthyRegions (success)', async () => {
    const fetchMock = async () => jsonResponse({ healthyRegions: ['us-east', 'eu-west'], allHealthy: false });

    await expect(probeRegionHealth('us-east', HEALTH_URL, 2000, fetchMock)).resolves.toBe(true);
  });

  it('is not made unhealthy by another region being down (no cross-region contamination)', async () => {
    // Single-region response from a healthy region while another region is down.
    const fetchMock = async () => jsonResponse({ healthyRegions: ['eu-west'], allHealthy: false });

    await expect(probeRegionHealth('eu-west', HEALTH_URL, 2000, fetchMock)).resolves.toBe(true);
  });

  it('reports unhealthy when the region is absent from healthyRegions (empty)', async () => {
    const fetchMock = async () => jsonResponse({ healthyRegions: [] }, 503);

    await expect(probeRegionHealth('us-east', HEALTH_URL, 2000, fetchMock)).resolves.toBe(false);
  });

  it('reports unhealthy on a malformed JSON body', async () => {
    const fetchMock = async () => new Response('<html>502 Bad Gateway</html>', { status: 200 });

    await expect(probeRegionHealth('us-east', HEALTH_URL, 2000, fetchMock)).resolves.toBe(false);
  });

  it('reports unhealthy when the body has no healthyRegions array', async () => {
    const fetchMock = async () => jsonResponse({ allHealthy: true });

    await expect(probeRegionHealth('us-east', HEALTH_URL, 2000, fetchMock)).resolves.toBe(false);
  });

  it('reports unhealthy on a denied (401/403) response even if the body claims health', async () => {
    const fetchMock = async () => jsonResponse({ healthyRegions: ['us-east'] }, 403);

    await expect(probeRegionHealth('us-east', HEALTH_URL, 2000, fetchMock)).resolves.toBe(false);
  });

  it('reports unhealthy when the probe times out', async () => {
    const hangingFetch = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted', 'AbortError')),
        );
      });

    const started = Date.now();
    await expect(probeRegionHealth('us-east', HEALTH_URL, 20, hangingFetch)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reports unhealthy on a network failure', async () => {
    const fetchMock = async () => {
      throw new TypeError('Failed to fetch');
    };

    await expect(probeRegionHealth('us-east', HEALTH_URL, 2000, fetchMock)).resolves.toBe(false);
  });
});

describe('isRegionHealthyInBody', () => {
  it('returns false for null, primitives, and arrays', () => {
    expect(isRegionHealthyInBody('us-east', null)).toBe(false);
    expect(isRegionHealthyInBody('us-east', 'us-east')).toBe(false);
    expect(isRegionHealthyInBody('us-east', ['us-east'])).toBe(false);
  });

  it('does not match region names by substring', () => {
    expect(isRegionHealthyInBody('us-east', { healthyRegions: ['us-east-2'] })).toBe(false);
  });
});

describe('resolveProbeTimeoutMs', () => {
  it('uses the default when unset', () => {
    expect(resolveProbeTimeoutMs(undefined)).toBe(DEFAULT_PROBE_TIMEOUT_MS);
  });

  it('uses a valid positive override', () => {
    expect(resolveProbeTimeoutMs('750')).toBe(750);
  });

  it.each(['abc', '0', '-5', ''])('falls back to the default for invalid value %j', (raw) => {
    expect(resolveProbeTimeoutMs(raw)).toBe(DEFAULT_PROBE_TIMEOUT_MS);
  });
});
