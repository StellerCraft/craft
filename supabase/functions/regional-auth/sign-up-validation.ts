/**
 * Sign-up request validation and profile construction.
 *
 * Kept free of Deno/HTTP imports so it can be unit-tested directly.
 */

export interface SignUpInput {
  email: string;
  password: string;
  metadata: Record<string, unknown>;
}

export type SignUpValidationCode = 'INVALID_REQUEST' | 'MISSING_FIELDS' | 'INVALID_EMAIL' | 'WEAK_PASSWORD';

export type SignUpValidation =
  | { ok: true; value: SignUpInput }
  | { ok: false; code: SignUpValidationCode; message: string };

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

/**
 * Profile fields owned by the server. Client-supplied metadata must never
 * set these, otherwise a caller could choose their own subscription tier,
 * region, or profile id.
 */
const SERVER_OWNED_PROFILE_FIELDS = new Set(['id', 'subscription_tier', 'created_at', 'region']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: SignUpValidationCode, message: string): SignUpValidation {
  return { ok: false, code, message };
}

/**
 * Validate a parsed sign-up request body. Accepts `unknown` because the body
 * comes straight from `req.json()` and may be any JSON value.
 */
export function validateSignUpRequest(body: unknown): SignUpValidation {
  if (!isPlainObject(body)) {
    return fail('INVALID_REQUEST', 'Request body must be a JSON object');
  }

  const { email, password, metadata } = body;

  if (email === undefined || email === null || password === undefined || password === null) {
    return fail('MISSING_FIELDS', 'Email and password are required');
  }
  if (typeof email !== 'string' || typeof password !== 'string') {
    return fail('INVALID_REQUEST', 'Email and password must be strings');
  }
  if (email === '' || password === '') {
    return fail('MISSING_FIELDS', 'Email and password are required');
  }
  if (!EMAIL_REGEX.test(email)) {
    return fail('INVALID_EMAIL', 'Invalid email format');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return fail('WEAK_PASSWORD', `Password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  }
  if (metadata !== undefined && metadata !== null && !isPlainObject(metadata)) {
    return fail('INVALID_REQUEST', 'Metadata must be a JSON object');
  }

  return {
    ok: true,
    value: { email, password, metadata: isPlainObject(metadata) ? metadata : {} },
  };
}

/**
 * Build the profile row for a new user. Server-owned fields are applied after
 * client metadata so they always win.
 */
export function buildProfileRecord(
  userId: string,
  region: string,
  createdAt: string,
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const clientFields = Object.fromEntries(
    Object.entries(metadata).filter(([key]) => !SERVER_OWNED_PROFILE_FIELDS.has(key)),
  );

  return {
    ...clientFields,
    id: userId,
    subscription_tier: 'free',
    created_at: createdAt,
    region,
  };
}
