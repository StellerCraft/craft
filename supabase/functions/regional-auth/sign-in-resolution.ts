/**
 * Sign-in request validation and cross-region failure resolution.
 *
 * Kept free of Deno/HTTP imports so it can be unit-tested directly.
 */

export const INVALID_CREDENTIALS_MESSAGE = 'Invalid login credentials';

export interface SignInInput {
  email: string;
  password: string;
  /** Present only when the requested region is supported; otherwise undefined. */
  region?: string;
}

export type SignInValidationCode = 'INVALID_REQUEST' | 'MISSING_FIELDS';

export type SignInValidation =
  | { ok: true; value: SignInInput }
  | { ok: false; code: SignInValidationCode; message: string };

export type RegionSignInOutcome = 'success' | 'invalid_credentials' | 'unavailable';

export interface RegionSignInAttempt {
  region: string;
  outcome: RegionSignInOutcome;
}

export type SignInFailureCode = 'AUTH_FAILED' | 'SERVICE_UNAVAILABLE';

export interface SignInFailure {
  code: SignInFailureCode;
  message: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate a parsed sign-in request body. Accepts `unknown` because the body
 * comes straight from `req.json()` and may be any JSON value.
 *
 * An unsupported `region` is dropped rather than rejected, matching how
 * `detectRegionFromRequest` ignores unknown overrides.
 */
export function validateSignInRequest(
  body: unknown,
  supportedRegions: readonly string[],
): SignInValidation {
  if (!isPlainObject(body)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Request body must be a JSON object' };
  }

  const { email, password, region } = body;

  if (email === undefined || email === null || password === undefined || password === null) {
    return { ok: false, code: 'MISSING_FIELDS', message: 'Email and password are required' };
  }
  if (typeof email !== 'string' || typeof password !== 'string') {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Email and password must be strings' };
  }
  if (email === '' || password === '') {
    return { ok: false, code: 'MISSING_FIELDS', message: 'Email and password are required' };
  }

  const requestedRegion =
    typeof region === 'string' && supportedRegions.includes(region) ? region : undefined;

  return { ok: true, value: { email, password, region: requestedRegion } };
}

export function isInvalidCredentialsError(message: string | null | undefined): boolean {
  return typeof message === 'string' && message.includes(INVALID_CREDENTIALS_MESSAGE);
}

/** Primary region first, then the remaining regions in their configured order. */
export function orderRegionsForSignIn(primary: string, allRegions: readonly string[]): string[] {
  return [primary, ...allRegions.filter((region) => region !== primary)];
}

/**
 * Decide the failure response once no region has signed the user in.
 *
 * 401 is returned only when every region definitively rejected the credentials.
 * If any region was unreachable or returned an unexpected response, the user may
 * exist there, so the client is told to retry (503) rather than being told its
 * password is wrong.
 */
export function resolveSignInFailure(attempts: readonly RegionSignInAttempt[]): SignInFailure {
  if (attempts.some((attempt) => attempt.outcome === 'unavailable')) {
    return {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Authentication is temporarily unavailable. Please try again.',
    };
  }

  return {
    code: 'AUTH_FAILED',
    message: 'Authentication failed in all regions. Invalid credentials.',
  };
}
