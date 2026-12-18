import { describe, expect, it } from 'vitest';
import {
  isInvalidCredentialsError,
  orderRegionsForSignIn,
  resolveSignInFailure,
  validateSignInRequest,
} from './sign-in-resolution.ts';

const REGIONS = ['us-east', 'eu-west', 'ap-southeast'] as const;

describe('validateSignInRequest', () => {
  it('accepts valid credentials and drops the region when none is given', () => {
    expect(validateSignInRequest({ email: 'user@example.com', password: 'secret' }, REGIONS)).toEqual({
      ok: true,
      value: { email: 'user@example.com', password: 'secret', region: undefined },
    });
  });

  it('keeps a supported region override', () => {
    expect(
      validateSignInRequest({ email: 'a@b.co', password: 'secret', region: 'eu-west' }, REGIONS),
    ).toMatchObject({ ok: true, value: { region: 'eu-west' } });
  });

  it('ignores an unsupported region instead of routing to it', () => {
    expect(
      validateSignInRequest({ email: 'a@b.co', password: 'secret', region: 'mars-1' }, REGIONS),
    ).toMatchObject({ ok: true, value: { region: undefined } });
  });

  it.each([
    ['empty object', {}],
    ['empty email', { email: '', password: 'secret' }],
    ['empty password', { email: 'a@b.co', password: '' }],
    ['null password', { email: 'a@b.co', password: null }],
  ])('rejects %s as MISSING_FIELDS', (_label, body) => {
    expect(validateSignInRequest(body, REGIONS)).toMatchObject({ ok: false, code: 'MISSING_FIELDS' });
  });

  it.each([
    ['null body', null],
    ['array body', ['a@b.co', 'secret']],
    ['string body', 'a@b.co'],
    ['numeric email', { email: 42, password: 'secret' }],
    ['object password', { email: 'a@b.co', password: { value: 'secret' } }],
  ])('rejects %s as INVALID_REQUEST', (_label, body) => {
    expect(validateSignInRequest(body, REGIONS)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  });
});

describe('isInvalidCredentialsError', () => {
  it('matches the Supabase bad-password message', () => {
    expect(isInvalidCredentialsError('Invalid login credentials')).toBe(true);
  });

  it.each([
    ['timeout', 'fetch failed: request timed out'],
    ['network', 'TypeError: error sending request'],
    ['no session', 'No session created'],
    ['empty', ''],
    ['missing', undefined],
  ])('does not treat %s as a credential rejection', (_label, message) => {
    expect(isInvalidCredentialsError(message)).toBe(false);
  });
});

describe('orderRegionsForSignIn', () => {
  it('tries the primary region first and then the rest in configured order', () => {
    expect(orderRegionsForSignIn('eu-west', REGIONS)).toEqual(['eu-west', 'us-east', 'ap-southeast']);
  });

  it('does not duplicate the primary region', () => {
    expect(orderRegionsForSignIn('us-east', REGIONS)).toEqual(['us-east', 'eu-west', 'ap-southeast']);
  });
});

describe('resolveSignInFailure', () => {
  it('returns AUTH_FAILED (401 semantics) when every region rejects the credentials', () => {
    const failure = resolveSignInFailure([
      { region: 'us-east', outcome: 'invalid_credentials' },
      { region: 'eu-west', outcome: 'invalid_credentials' },
      { region: 'ap-southeast', outcome: 'invalid_credentials' },
    ]);

    expect(failure.code).toBe('AUTH_FAILED');
  });

  it('returns SERVICE_UNAVAILABLE when every region is unreachable (timeout/network)', () => {
    const failure = resolveSignInFailure([
      { region: 'us-east', outcome: 'unavailable' },
      { region: 'eu-west', outcome: 'unavailable' },
      { region: 'ap-southeast', outcome: 'unavailable' },
    ]);

    expect(failure.code).toBe('SERVICE_UNAVAILABLE');
    expect(failure.message).not.toMatch(/invalid/i);
  });

  it('returns SERVICE_UNAVAILABLE when a region is unreachable even if another rejected the password', () => {
    // The user may exist in the unreachable region, so "invalid credentials" would be unsafe to claim.
    const failure = resolveSignInFailure([
      { region: 'us-east', outcome: 'invalid_credentials' },
      { region: 'eu-west', outcome: 'unavailable' },
      { region: 'ap-southeast', outcome: 'invalid_credentials' },
    ]);

    expect(failure.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('does not leak provider error text in the failure message', () => {
    const failure = resolveSignInFailure([{ region: 'us-east', outcome: 'unavailable' }]);

    expect(failure.message).toBe('Authentication is temporarily unavailable. Please try again.');
  });
});
