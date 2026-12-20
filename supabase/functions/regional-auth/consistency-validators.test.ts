import { beforeEach, describe, expect, it, vi } from 'vitest';

const { responses, authResponses, mutations } = vi.hoisted(() => ({
  responses: {} as Record<string, { data: unknown; error: { message: string } | null; count?: number | null }>,
  authResponses: {} as Record<string, { data: { user: { id: string } | null }; error: { message: string } | null }>,
  mutations: [] as Array<{ region: string; operation: string; value: unknown }>,
}));

vi.mock('../_shared/regions.ts', () => ({
  SUPPORTED_REGIONS: ['us-east-1', 'eu-west-1', 'ap-southeast-1'],
}));

vi.mock('./auth-utils.ts', () => ({
  getRegionalSupabaseAdmin: (region: string) => {
    const makeBuilder = (operation = 'select') => {
      const builder: any = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.gte = vi.fn(() => builder);
      builder.single = vi.fn(() => Promise.resolve(responses[region] ?? { data: null, error: { message: 'not found' } }));
      builder.update = vi.fn((value: unknown) => {
        mutations.push({ region, operation: 'update', value });
        return builder;
      });
      builder.insert = vi.fn((value: unknown) => {
        mutations.push({ region, operation: 'insert', value });
        return builder;
      });
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(responses[region] ?? { data: null, error: null }).then(resolve, reject);
      return builder;
    };
    return {
      from: vi.fn(() => makeBuilder()),
      auth: { getUser: vi.fn(() => Promise.resolve(authResponses[region] ?? { data: { user: null }, error: { message: 'invalid token' } })) },
    };
  },
}));

import {
  repairUserStateConsistency,
  syncUserProfileToAllRegions,
  validateAuditLogConsistency,
  validateTokenConsistency,
  validateUserStateConsistency,
} from './consistency-validators.ts';

beforeEach(() => {
  for (const key of Object.keys(responses)) delete responses[key];
  for (const key of Object.keys(authResponses)) delete authResponses[key];
  mutations.length = 0;
});

describe('regional auth consistency matrix', () => {
  it('reports profiles with the same tier as consistent across all regions', async () => {
    for (const region of ['us-east-1', 'eu-west-1', 'ap-southeast-1']) {
      responses[region] = { data: { id: 'user-1', subscription_tier: 'pro', updated_at: '2026-12-01T00:00:00Z' }, error: null };
    }
    const result = await validateUserStateConsistency('user-1');
    expect(result.consistent).toBe(true);
    expect(result.mismatches).toEqual([]);
    expect(result.syncRequired).toBe(false);
  });

  it('flags differing subscription tiers as requiring synchronization', async () => {
    responses['us-east-1'] = { data: { id: 'user-1', subscription_tier: 'pro' }, error: null };
    responses['eu-west-1'] = { data: { id: 'user-1', subscription_tier: 'free' }, error: null };
    responses['ap-southeast-1'] = { data: { id: 'user-1', subscription_tier: 'pro' }, error: null };
    const result = await validateUserStateConsistency('user-1');
    expect(result.consistent).toBe(false);
    expect(result.syncRequired).toBe(true);
    expect(result.mismatches).toEqual([expect.stringContaining('subscription tier')]);
  });

  it('validates an access token against every region and reports a user mismatch', async () => {
    authResponses['us-east-1'] = { data: { user: { id: 'user-1' } }, error: null };
    authResponses['eu-west-1'] = { data: { user: { id: 'user-2' } }, error: null };
    authResponses['ap-southeast-1'] = { data: { user: { id: 'user-1' } }, error: null };
    const result = await validateTokenConsistency('user-1', 'fixture-token');
    expect(result.valid).toBe(false);
    expect(result.regions).toEqual({ 'us-east-1': true, 'eu-west-1': false, 'ap-southeast-1': true });
    expect(result.mismatches).toEqual([expect.stringContaining('eu-west-1')]);
  });

  it('syncs a source profile into existing and missing regional rows', async () => {
    const profile = { id: 'user-1', subscription_tier: 'pro' };
    responses['us-east-1'] = { data: profile, error: null };
    responses['eu-west-1'] = { data: { id: 'user-1' }, error: null };
    responses['ap-southeast-1'] = { data: null, error: null };
    const result = await syncUserProfileToAllRegions('user-1', 'us-east-1');
    expect(result.success).toBe(true);
    expect(result.synced).toEqual({ 'us-east-1': true, 'eu-west-1': true, 'ap-southeast-1': true });
    expect(mutations).toEqual([
      { region: 'eu-west-1', operation: 'update', value: profile },
      { region: 'ap-southeast-1', operation: 'insert', value: [profile] },
    ]);
  });

  it('does not report audit count differences as inconsistent', async () => {
    responses['us-east-1'] = { data: null, count: 12, error: null };
    responses['eu-west-1'] = { data: null, count: 0, error: null };
    responses['ap-southeast-1'] = { data: null, count: 4, error: null };
    const result = await validateAuditLogConsistency('user-1');
    expect(result.consistent).toBe(true);
    expect(result.regions).toEqual({ 'us-east-1': 12, 'eu-west-1': 0, 'ap-southeast-1': 4 });
    expect(result.message).toContain('counts differ by design');
  });

  it('marks a regional audit query error as unavailable without exposing row data', async () => {
    responses['us-east-1'] = { data: null, count: 2, error: null };
    responses['eu-west-1'] = { data: null, count: null, error: { message: 'database unavailable' } };
    responses['ap-southeast-1'] = { data: null, count: 0, error: null };
    const result = await validateAuditLogConsistency('user-1');
    expect(result.consistent).toBe(false);
    expect(result.regions['eu-west-1']).toBe(-1);
    expect(result.message).toContain('eu-west-1');
    expect(result.message).not.toContain('user-1');
  });

  it('repairs non-authority regions from the selected authority profile', async () => {
    const profile = { id: 'user-1', subscription_tier: 'pro' };
    responses['us-east-1'] = { data: profile, error: null };
    responses['eu-west-1'] = { data: null, error: null };
    responses['ap-southeast-1'] = { data: null, error: null };
    const result = await repairUserStateConsistency('user-1', 'us-east-1');
    expect(result.repaired).toBe(true);
    expect(result.authorityRegion).toBe('us-east-1');
    expect(result.repairs).toMatchObject({ 'us-east-1': { repaired: true }, 'eu-west-1': { repaired: true }, 'ap-southeast-1': { repaired: true } });
  });
});
