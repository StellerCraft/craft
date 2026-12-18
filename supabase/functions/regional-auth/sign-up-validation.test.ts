import { describe, expect, it } from 'vitest';
import { buildProfileRecord, validateSignUpRequest } from './sign-up-validation.ts';

describe('validateSignUpRequest', () => {
  it('accepts a valid body and defaults metadata to an empty object', () => {
    const result = validateSignUpRequest({ email: 'user@example.com', password: 'password123' });

    expect(result).toEqual({
      ok: true,
      value: { email: 'user@example.com', password: 'password123', metadata: {} },
    });
  });

  it('passes through object metadata', () => {
    const result = validateSignUpRequest({
      email: 'user@example.com',
      password: 'password123',
      metadata: { firstName: 'Ada' },
    });

    expect(result.ok && result.value.metadata).toEqual({ firstName: 'Ada' });
  });

  it.each([
    ['empty object', {}],
    ['empty email', { email: '', password: 'password123' }],
    ['empty password', { email: 'user@example.com', password: '' }],
    ['null email', { email: null, password: 'password123' }],
  ])('rejects %s as MISSING_FIELDS', (_label, body) => {
    expect(validateSignUpRequest(body)).toMatchObject({ ok: false, code: 'MISSING_FIELDS' });
  });

  it.each([
    ['null body', null],
    ['array body', [{ email: 'user@example.com', password: 'password123' }]],
    ['string body', 'user@example.com'],
    ['number body', 42],
  ])('rejects malformed %s as INVALID_REQUEST', (_label, body) => {
    expect(validateSignUpRequest(body)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  });

  it('rejects non-string email or password instead of coercing them', () => {
    expect(validateSignUpRequest({ email: ['user@example.com'], password: 'password123' }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(validateSignUpRequest({ email: 'user@example.com', password: 12345678 }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  });

  it('rejects an invalid email format', () => {
    expect(validateSignUpRequest({ email: 'invalid.email', password: 'password123' }))
      .toMatchObject({ ok: false, code: 'INVALID_EMAIL' });
  });

  it('rejects passwords shorter than 8 characters', () => {
    expect(validateSignUpRequest({ email: 'user@example.com', password: 'short' }))
      .toMatchObject({ ok: false, code: 'WEAK_PASSWORD' });
  });

  it.each([
    ['array', ['firstName', 'Ada']],
    ['string', 'Ada'],
  ])('rejects %s metadata as INVALID_REQUEST', (_label, metadata) => {
    expect(validateSignUpRequest({ email: 'user@example.com', password: 'password123', metadata }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  });
});

describe('buildProfileRecord', () => {
  const createdAt = '2026-12-18T00:00:00.000Z';

  it('builds the profile from server-owned fields plus client metadata', () => {
    expect(buildProfileRecord('user-1', 'eu-west', createdAt, { firstName: 'Ada' })).toEqual({
      firstName: 'Ada',
      id: 'user-1',
      subscription_tier: 'free',
      created_at: createdAt,
      region: 'eu-west',
    });
  });

  it('ignores client metadata that tries to set server-owned fields', () => {
    const profile = buildProfileRecord('user-1', 'eu-west', createdAt, {
      id: 'someone-else',
      subscription_tier: 'enterprise',
      created_at: '1999-01-01T00:00:00.000Z',
      region: 'us-east',
      firstName: 'Ada',
    });

    expect(profile).toEqual({
      firstName: 'Ada',
      id: 'user-1',
      subscription_tier: 'free',
      created_at: createdAt,
      region: 'eu-west',
    });
  });
});
