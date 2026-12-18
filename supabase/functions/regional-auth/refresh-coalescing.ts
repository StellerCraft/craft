/**
 * Refresh-token race handling for the regional token refresh function.
 *
 * Supabase refresh tokens are single-use: the first successful exchange rotates
 * the token, and any later exchange with the old value is rejected. Two
 * concurrent refreshes that carry the same token therefore race, and the loser
 * used to walk the other regions with an already-consumed token. Those regions
 * can lag behind the rotation and mint a second session from the old token.
 *
 * This module provides:
 * - `isRefreshTokenRejection`: classifies an error as an authoritative token
 *   rejection (stop falling back) versus a transport/region error (try next).
 * - `createRefreshCoalescer`: shares one in-flight refresh per token so
 *   concurrent callers in the same instance receive the same result.
 *
 * Token values and provider error payloads are never logged or returned here.
 */

const TOKEN_REJECTION_PATTERNS = [
  'Invalid Refresh Token',
  'Refresh Token Not Found',
  'Refresh Token Already Used',
  'Token expired',
];

/** True when the provider rejected the refresh token itself (not a transport failure). */
export function isRefreshTokenRejection(message: string | undefined): boolean {
  if (!message) return false;
  return TOKEN_REJECTION_PATTERNS.some((pattern) => message.includes(pattern));
}

export interface RefreshCoalescer {
  /**
   * Runs `task` for `key`, or joins the refresh already in flight for `key`.
   * The entry is removed once the task settles, so later calls start fresh.
   */
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Number of refreshes currently in flight (for tests and diagnostics). */
  readonly inFlightCount: number;
}

export function createRefreshCoalescer(): RefreshCoalescer {
  const inFlight = new Map<string, Promise<unknown>>();

  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const existing = inFlight.get(key);
      if (existing) {
        return existing as Promise<T>;
      }

      const pending = task().finally(() => {
        if (inFlight.get(key) === pending) {
          inFlight.delete(key);
        }
      });
      inFlight.set(key, pending);
      return pending;
    },
    get inFlightCount() {
      return inFlight.size;
    },
  };
}
