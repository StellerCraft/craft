/**
 * Pending sign-up repair selection for the regional-auth-reconcile function.
 *
 * Records whose repair keeps failing stay `syncStatus: 'pending'` and are
 * re-selected on every request. Without a deterministic order, the same
 * failing records could fill every batch and records beyond the batch size
 * would never be attempted. Ordering by least-recently-attempted (never
 * attempted first) guarantees each pending record gets a turn.
 */

export const PENDING_REPAIR_BATCH_SIZE = 100;

export interface PendingRepairRecord {
  id: string;
  user_id: string;
  region: string | null;
  details: Record<string, unknown> | null;
}

// Minimal structural type for the query builder methods used here, so the
// helper can be exercised without a live Supabase client.
export interface PendingRepairQuery extends PromiseLike<{ data: PendingRepairRecord[] | null; error: { message: string } | null }> {
  eq(column: string, value: unknown): PendingRepairQuery;
  contains(column: string, value: unknown): PendingRepairQuery;
  not(column: string, operator: string, value: unknown): PendingRepairQuery;
  order(column: string, options: { ascending?: boolean; nullsFirst?: boolean }): PendingRepairQuery;
  limit(count: number): PendingRepairQuery;
}

export interface PendingRepairClient {
  from(table: 'auth_audit_logs'): {
    select(columns: string): PendingRepairQuery;
  };
}

export async function loadPendingSignupRepairs(
  admin: PendingRepairClient,
  batchSize: number = PENDING_REPAIR_BATCH_SIZE,
): Promise<{ data: PendingRepairRecord[]; error: { message: string } | null }> {
  const { data, error } = await admin
    .from('auth_audit_logs')
    .select('id, user_id, region, details')
    .eq('event_type', 'failure')
    .contains('details', { syncStatus: 'pending' })
    .not('user_id', 'is', null)
    // Least-recently-attempted first; never-attempted records (null) sort first.
    .order('details->>repairAttemptedAt', { ascending: true, nullsFirst: true })
    // Stable tie-break so batches are deterministic.
    .order('id', { ascending: true })
    .limit(batchSize);

  return { data: data ?? [], error };
}
