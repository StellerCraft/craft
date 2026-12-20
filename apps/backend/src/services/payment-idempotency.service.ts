import { createClient } from '@/lib/supabase/server';

/**
 * Payment Idempotency Service
 *
 * Manages idempotency keys for Stripe payment operations to ensure
 * that retried operations do not create duplicate charges.
 *
 * Idempotency keys are stored in the database and include:
 * - Unique key per operation
 * - Stripe API response for caching
 * - Expiration time (24 hours)
 *
 * Usage:
 *   const key = await idempotencyService.generateKey(userId, 'checkout_session');
 *   const response = await stripe.checkout.sessions.create({...}, {idempotencyKey: key});
 *   await idempotencyService.storeResponse(key, response);
 */

export type PaymentOperationType = 'checkout_session' | 'subscription' | 'cancel' | 'update';

const MAX_FINGERPRINT_LENGTH = 256;
const FINGERPRINT_PATTERN = /^[A-Za-z0-9._:-]+$/;

/**
 * Normalize and validate a caller-supplied request fingerprint.
 * Returns `null` when no fingerprint was supplied, and throws a sanitized
 * error when the fingerprint is malformed so callers cannot accidentally
 * collapse distinct checkout requests onto the same idempotency key.
 */
export function normalizeRequestFingerprint(fingerprint?: string | null): string | null {
  if (fingerprint === undefined || fingerprint === null) {
    return null;
  }

  if (typeof fingerprint !== 'string') {
    throw new Error('Invalid request fingerprint');
  }

  const trimmed = fingerprint.trim();
  if (trimmed.length === 0) {
    throw new Error('Invalid request fingerprint');
  }

  if (trimmed.length > MAX_FINGERPRINT_LENGTH || !FINGERPRINT_PATTERN.test(trimmed)) {
    throw new Error('Invalid request fingerprint');
  }

  return trimmed;
}

function assertNonEmptyId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const message = (error as { message?: unknown }).message;
  return (
    code === 'ETIMEDOUT' ||
    code === '57014' ||
    (typeof message === 'string' && /timeout|timed out/i.test(message))
  );
}

export class PaymentIdempotencyService {
  /**
   * Return an existing unexpired idempotency key for this logical operation,
   * or mint and persist a new one if none exists.
   *
   * Retried calls for the same (userId, operationType[, requestFingerprint])
   * within the 24-hour expiry window will receive the same key, allowing
   * Stripe to short-circuit to its cached response rather than processing a
   * duplicate charge.
   *
   * Checkout sessions require a stable request fingerprint so that distinct
   * carts never share a key and retried checkouts always resolve to the same
   * key even under concurrent requests.
   *
   * @param userId           - The user initiating the payment operation.
   * @param operationType    - The type of payment operation.
   * @param requestFingerprint - Optional caller-supplied fingerprint that
   *   further distinguishes otherwise identical operations (e.g. a hash of
   *   cart contents). Required for `checkout_session`.
   */
  async generateKey(
    userId: string,
    operationType: PaymentOperationType,
    requestFingerprint?: string,
  ): Promise<string> {
    const safeUserId = assertNonEmptyId(userId, 'user id');
    const fingerprint = normalizeRequestFingerprint(requestFingerprint);

    if (operationType === 'checkout_session' && fingerprint === null) {
      throw new Error('Request fingerprint is required for checkout sessions');
    }

    const supabase = createClient();
    const now = new Date().toISOString();

    // ── 1. Look up an existing, unexpired key for this logical operation ──────
    let lookupQuery = supabase
      .from('payment_idempotency_keys')
      .select('idempotency_key')
      .eq('user_id', safeUserId)
      .eq('operation_type', operationType)
      .gt('expires_at', now);

    if (fingerprint !== null) {
      lookupQuery = lookupQuery.eq('request_fingerprint', fingerprint);
    } else {
      lookupQuery = lookupQuery.is('request_fingerprint', null);
    }

    const { data: existing, error: lookupError } = await lookupQuery
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    // PGRST116 = "no rows returned" — that is the expected cache-miss path.
    if (lookupError && lookupError.code !== 'PGRST116') {
      if (isTimeoutError(lookupError)) {
        throw new Error('Timed out looking up idempotency key');
      }
      throw new Error('Failed to look up idempotency key');
    }

    if (existing?.idempotency_key) {
      return existing.idempotency_key;
    }

    // Generation and conflict resolution must stay in one database transaction.
    const { data: key, error: rpcError } = await supabase.rpc(
      'generate_payment_idempotency_key',
      {
        p_user_id: safeUserId,
        p_operation_type: operationType,
        p_request_fingerprint: fingerprint,
      },
    );

    if (rpcError) {
      if (isTimeoutError(rpcError)) {
        throw new Error('Timed out generating idempotency key');
      }
      throw new Error('Failed to generate idempotency key atomically');
    }

    if (typeof key !== 'string' || key.length === 0) {
      throw new Error('Failed to generate idempotency key atomically: RPC returned no key');
    }

    return key;
  }

  /**
   * Retrieve an existing idempotency key and its cached response.
   * Returns null if the key doesn't exist or has expired.
   */
  async getKey(userId: string, key: string) {
    const safeUserId = assertNonEmptyId(userId, 'user id');
    const safeKey = assertNonEmptyId(key, 'idempotency key');
    const supabase = createClient();

    const { data, error } = await supabase
      .from('payment_idempotency_keys')
      .select('*')
      .eq('user_id', safeUserId)
      .eq('idempotency_key', safeKey)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();

    if (error && error.code === 'PGRST116') {
      return null;
    }

    if (error) {
      if (isTimeoutError(error)) {
        throw new Error('Timed out retrieving idempotency key');
      }
      throw new Error('Failed to retrieve idempotency key');
    }

    return data ?? null;
  }

  /**
   * Store the Stripe API response for an idempotency key.
   * This allows retried requests to return the cached response.
   * Repeated calls for the same key are safe and idempotent.
   */
  async storeResponse(key: string, response: unknown): Promise<void> {
    const safeKey = assertNonEmptyId(key, 'idempotency key');
    if (response === undefined || response === null) {
      throw new Error('Invalid idempotency response');
    }

    const supabase = createClient();

    const { error } = await supabase
      .from('payment_idempotency_keys')
      .update({
        stripe_response: response,
      })
      .eq('idempotency_key', safeKey);

    if (error) {
      if (isTimeoutError(error)) {
        throw new Error('Timed out storing idempotency response');
      }
      throw new Error('Failed to store idempotency response');
    }
  }

  /**
   * Clean up expired idempotency keys.
   * Should be called periodically (e.g., via cron job).
   */
  async cleanupExpiredKeys(): Promise<number> {
    const supabase = createClient();

    const { data, error } = await supabase
      .from('payment_idempotency_keys')
      .delete()
      .lt('expires_at', new Date().toISOString());

    if (error) {
      if (isTimeoutError(error)) {
        throw new Error('Timed out cleaning up idempotency keys');
      }
      throw new Error('Failed to cleanup idempotency keys');
    }

    return data?.length ?? 0;
  }

}

export const paymentIdempotencyService = new PaymentIdempotencyService();
