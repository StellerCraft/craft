/**
 * Session claim validation tests for verifyRegionalJWT.
 *
 * Exercises the real auth-utils implementation with the Supabase client and
 * region config mocked (no network). Covers success, empty/malformed tokens,
 * denied tokens, incomplete claims, subject mismatch, and transport failures
 * (timeout/exception). Retries are not performed by verifyRegionalJWT; callers
 * treat any invalid result as a 401 TOKEN_ERROR.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockGetUser = vi.fn();

vi.mock('https://esm.sh/@supabase/supabase-js@2.39.7', () => ({
  createClient: vi.fn(() => ({
    auth: { getUser: mockGetUser },
  })),
}));

vi.mock('../_shared/regions.ts', () => ({
  SUPPORTED_REGIONS: ['us-east', 'eu-west'],
  getRegionalEndpointConfig: vi.fn(() => ({
    supabaseUrl: 'https://example.invalid',
    anonKey: 'anon',
    serviceRoleKey: 'service',
  })),
  detectRegionFromRequest: vi.fn(() => 'us-east'),
}));

import { verifyRegionalJWT } from './auth-utils.ts';

const USER_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_USER_ID = '22222222-2222-2222-2222-222222222222';

describe('verifyRegionalJWT session claim validation', () => {
  beforeEach(() => {
    mockGetUser.mockReset();
  });

  it('accepts a valid token whose subject matches the expected user', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: USER_ID, email: 'a@example.com' } },
      error: null,
    });

    const result = await verifyRegionalJWT('valid.jwt.token', 'us-east', USER_ID);

    expect(result.valid).toBe(true);
    expect(result.payload).toEqual({ user_id: USER_ID, email: 'a@example.com' });
  });

  it('accepts a valid token when no expected user is supplied', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: USER_ID, email: null } },
      error: null,
    });

    const result = await verifyRegionalJWT('valid.jwt.token', 'us-east');

    expect(result.valid).toBe(true);
  });

  it('rejects an empty token without calling the auth service', async () => {
    const result = await verifyRegionalJWT('', 'us-east', USER_ID);

    expect(result).toEqual({ valid: false, error: 'Missing token' });
    expect(mockGetUser).not.toHaveBeenCalled();
  });

  it('rejects a whitespace-only token without calling the auth service', async () => {
    const result = await verifyRegionalJWT('   ', 'us-east', USER_ID);

    expect(result.valid).toBe(false);
    expect(mockGetUser).not.toHaveBeenCalled();
  });

  it('rejects a malformed token reported as denied by the auth service', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: null },
      error: { message: 'invalid JWT: unable to parse or verify signature' },
    });

    const result = await verifyRegionalJWT('not-a-jwt', 'us-east', USER_ID);

    expect(result.valid).toBe(false);
    expect(result.error).toContain('invalid JWT');
  });

  it('rejects when the auth service returns no user', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });

    const result = await verifyRegionalJWT('token', 'us-east', USER_ID);

    expect(result).toEqual({ valid: false, error: 'Invalid token' });
  });

  it('rejects a token with an incomplete claim set (empty user id)', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: '', email: 'a@example.com' } },
      error: null,
    });

    const result = await verifyRegionalJWT('token', 'us-east');

    expect(result).toEqual({ valid: false, error: 'Incomplete token claims' });
  });

  it('rejects a token whose subject does not match the expected user', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: OTHER_USER_ID, email: 'b@example.com' } },
      error: null,
    });

    const result = await verifyRegionalJWT('token', 'us-east', USER_ID);

    expect(result).toEqual({ valid: false, error: 'Token subject mismatch' });
  });

  it('returns invalid (not throw) when the auth call times out or the network fails', async () => {
    mockGetUser.mockRejectedValue(new Error('request timed out after 5000ms'));

    const result = await verifyRegionalJWT('token', 'us-east', USER_ID);

    expect(result.valid).toBe(false);
    expect(result.error).toContain('timed out');
  });

  it('does not echo the token value in its error output', async () => {
    const secret = 'eyJsecret.payload.signature';
    mockGetUser.mockResolvedValue({
      data: { user: null },
      error: { message: 'invalid JWT' },
    });

    const result = await verifyRegionalJWT(secret, 'us-east', USER_ID);

    expect(JSON.stringify(result)).not.toContain(secret);
  });
});
