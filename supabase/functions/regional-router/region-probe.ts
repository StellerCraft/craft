/**
 * Region health probe used by the regional router.
 *
 * The probe asks a region's `regional-health-check` endpoint about ONE region
 * (`?region=`). Without the filter the endpoint checks every region and waits
 * for the slowest one, so a single slow region would exceed the router's probe
 * budget for every endpoint and mark all of them unhealthy.
 *
 * Any failure (non-2xx, malformed body, timeout, network error) is reported as
 * unhealthy. Response bodies are never logged or returned.
 */

export const DEFAULT_PROBE_TIMEOUT_MS = 2000;

/** Parses REGION_HEALTH_PROBE_TIMEOUT_MS, falling back to the default for invalid values. */
export function resolveProbeTimeoutMs(raw: string | undefined): number {
  const parsed = parseInt(raw ?? String(DEFAULT_PROBE_TIMEOUT_MS), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PROBE_TIMEOUT_MS;
}

/** True only when the body is an object whose `healthyRegions` array contains `region`. */
export function isRegionHealthyInBody(region: string, body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const healthyRegions = (body as { healthyRegions?: unknown }).healthyRegions;
  return Array.isArray(healthyRegions) && healthyRegions.includes(region);
}

export async function probeRegionHealth(
  region: string,
  healthCheckUrl: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const url = `${healthCheckUrl}?region=${encodeURIComponent(region)}`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) return false;

    const body: unknown = await response.json();
    return isRegionHealthyInBody(region, body);
  } catch {
    // Timeout, DNS/network failure, or non-JSON body: treat the region as unhealthy.
    return false;
  }
}
