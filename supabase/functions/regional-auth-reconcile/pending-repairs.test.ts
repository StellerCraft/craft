import { describe, expect, it, vi } from 'vitest';
import {
  PENDING_REPAIR_BATCH_SIZE,
  loadPendingSignupRepairs,
  type PendingRepairClient,
  type PendingRepairRecord,
} from './pending-repairs.ts';

type Result = { data: PendingRepairRecord[] | null; error: { message: string } | null };

// Records every builder call and resolves to the supplied result when awaited.
function createFakeClient(result: Result) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['eq', 'contains', 'not', 'order', 'limit']) {
    builder[method] = vi.fn((...args: unknown[]) => {
      calls.push({ method, args });
      return builder;
    });
  }
  builder.select = vi.fn((columns: string) => {
    calls.push({ method: 'select', args: [columns] });
    return builder;
  });
  builder.then = (resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);

  const client = {
    from: vi.fn(() => builder),
  } as unknown as PendingRepairClient;

  return { client, calls, from: (client as unknown as { from: ReturnType<typeof vi.fn> }).from };
}

describe('loadPendingSignupRepairs', () => {
  it('returns pending records in least-recently-attempted order with a stable tie-break', async () => {
    const records: PendingRepairRecord[] = [
      { id: 'a', user_id: 'u1', region: 'us-east', details: { syncStatus: 'pending' } },
    ];
    const { client, calls, from } = createFakeClient({ data: records, error: null });

    const result = await loadPendingSignupRepairs(client);

    expect(from).toHaveBeenCalledWith('auth_audit_logs');
    expect(result).toEqual({ data: records, error: null });
    expect(calls).toEqual([
      { method: 'select', args: ['id, user_id, region, details'] },
      { method: 'eq', args: ['event_type', 'failure'] },
      { method: 'contains', args: ['details', { syncStatus: 'pending' }] },
      { method: 'not', args: ['user_id', 'is', null] },
      {
        method: 'order',
        args: ['details->>repairAttemptedAt', { ascending: true, nullsFirst: true }],
      },
      { method: 'order', args: ['id', { ascending: true }] },
      { method: 'limit', args: [PENDING_REPAIR_BATCH_SIZE] },
    ]);
  });

  it('returns an empty list when no records are pending', async () => {
    const { client } = createFakeClient({ data: null, error: null });

    await expect(loadPendingSignupRepairs(client)).resolves.toEqual({ data: [], error: null });
  });

  it('honours a custom batch size', async () => {
    const { client, calls } = createFakeClient({ data: [], error: null });

    await loadPendingSignupRepairs(client, 5);

    expect(calls.at(-1)).toEqual({ method: 'limit', args: [5] });
  });

  it('surfaces query errors without throwing so the caller can report the region', async () => {
    const { client } = createFakeClient({ data: null, error: { message: 'permission denied' } });

    await expect(loadPendingSignupRepairs(client)).resolves.toEqual({
      data: [],
      error: { message: 'permission denied' },
    });
  });
});
