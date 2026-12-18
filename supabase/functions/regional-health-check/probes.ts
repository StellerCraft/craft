/**
 * Individual health probes for a regional Supabase instance.
 *
 * Each probe is isolated and never throws: any failure (network error,
 * timeout, non-2xx, thrown client error) resolves to `false`. This lets a
 * region with one failing probe still have the other probe evaluated, so
 * the derived state is `degraded` rather than collapsing to `down`.
 */

export const AUTH_PROBE_TIMEOUT_MS = 5000;

/**
 * Database probe. `query` is invoked inside the guard, so a thrown error
 * (e.g. client construction or transport failure) is recorded as unhealthy.
 */
export async function probeDatabase(
  query: () => PromiseLike<{ error: unknown }>,
): Promise<boolean> {
  try {
    const { error } = await query();
    return !error;
  } catch {
    return false;
  }
}

/**
 * Auth probe: real network round-trip to the unauthenticated
 * `/auth/v1/health` endpoint. Only 2xx responses count as healthy.
 */
export async function probeAuth(
  supabaseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = AUTH_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${supabaseUrl}/auth/v1/health`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}
