import Stripe from "stripe";

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;

if (!STRIPE_SECRET_KEY) {
  throw new Error("STRIPE_SECRET_KEY is not configured");
}

export const stripe = new Stripe(STRIPE_SECRET_KEY, {
  apiVersion: "2024-06-20",
  maxNetworkRetries: 2,
  timeout: 10_000,
});

export interface CreatePortalSessionParams {
  customerId: string;
  returnUrl: string;
}

export interface PortalSessionResult {
  url: string;
  expiresAt: number;
}

const MIN_PORTAL_EXPIRY_SECONDS = 60;
const MAX_PORTAL_EXPIRY_SECONDS = 24 * 60 * 60;

export class StripePortalError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code: string, statusCode = 400) {
    super(message);
    this.name = "StripePortalError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function assertValidCustomerId(customerId: string): void {
  if (typeof customerId !== "string" || customerId.trim().length === 0) {
    throw new StripePortalError(
      "A valid customer id is required",
      "invalid_customer_id",
      400,
    );
  }
}

function assertValidReturnUrl(returnUrl: string): void {
  if (typeof returnUrl !== "string" || returnUrl.trim().length === 0) {
    throw new StripePortalError(
      "A valid return URL is required",
      "invalid_return_url",
      400,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(returnUrl);
  } catch {
    throw new StripePortalError(
      "Return URL must be a valid absolute URL",
      "invalid_return_url",
      400,
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new StripePortalError(
      "Return URL must use http or https",
      "invalid_return_url",
      400,
    );
  }
}

/**
 * Normalizes a portal session expiry into a safe, bounded timestamp.
 *
 * Stripe requires the expiry to be in the future and within a bounded window.
 * Edge cases handled here:
 *  - missing / non-finite / non-numeric expiry -> default window
 *  - expiry in the past or too close to now -> clamped to minimum
 *  - expiry too far in the future -> clamped to maximum
 */
export function normalizePortalExpiry(
  expirySeconds: number | undefined | null,
  nowMs: number = Date.now(),
): number {
  const nowSeconds = Math.floor(nowMs / 1000);
  const minExpiry = nowSeconds + MIN_PORTAL_EXPIRY_SECONDS;
  const maxExpiry = nowSeconds + MAX_PORTAL_EXPIRY_SECONDS;

  if (
    typeof expirySeconds !== "number" ||
    !Number.isFinite(expirySeconds) ||
    Number.isNaN(expirySeconds)
  ) {
    return minExpiry;
  }

  const normalized = Math.floor(expirySeconds);

  if (normalized < minExpiry) {
    return minExpiry;
  }

  if (normalized > maxExpiry) {
    return maxExpiry;
  }

  return normalized;
}

/**
 * Creates a Stripe billing portal session with deterministic expiry handling.
 *
 * Retries transient network/timeout failures a bounded number of times and
 * surfaces a stable, non-leaky error shape for callers.
 */
export async function createPortalSession(
  params: CreatePortalSessionParams,
  options: { expirySeconds?: number; maxRetries?: number } = {},
): Promise<PortalSessionResult> {
  assertValidCustomerId(params.customerId);
  assertValidReturnUrl(params.returnUrl);

  const expiry = normalizePortalExpiry(options.expirySeconds);
  const maxRetries = Math.max(0, Math.min(options.maxRetries ?? 2, 5));

  let attempt = 0;
  let lastError: unknown;

  while (attempt <= maxRetries) {
    try {
      const session = await stripe.billingPortal.sessions.create({
        customer: params.customerId,
        return_url: params.returnUrl,
        expires_at: expiry,
      });

      if (!session || typeof session.url !== "string" || session.url.length === 0) {
        throw new StripePortalError(
          "Stripe did not return a portal URL",
          "portal_session_missing_url",
          502,
        );
      }

      return {
        url: session.url,
        expiresAt: expiry,
      };
    } catch (error) {
      lastError = error;

      if (error instanceof StripePortalError) {
        throw error;
      }

      const isRetryable = isRetryableStripeError(error);
      if (!isRetryable || attempt === maxRetries) {
        break;
      }

      attempt += 1;
      await delay(backoffMs(attempt));
    }
  }

  throw toPortalError(lastError);
}

function isRetryableStripeError(error: unknown): boolean {
  if (!(error instanceof Stripe.errors.StripeError)) {
    return false;
  }

  if (error.type === "StripeConnectionError") {
    return true;
  }

  if (error.type === "StripeAPIError") {
    return true;
  }

  if (error.type === "StripeRateLimitError") {
    return true;
  }

  return false;
}

function backoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** (attempt - 1), 8000);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toPortalError(error: unknown): StripePortalError {
  if (error instanceof StripePortalError) {
    return error;
  }

  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    return new StripePortalError(
      "Unable to create billing portal session",
      "portal_invalid_request",
      400,
    );
  }

  if (error instanceof Stripe.errors.StripeAuthenticationError) {
    return new StripePortalError(
      "Billing portal is temporarily unavailable",
      "portal_auth_error",
      502,
    );
  }

  if (error instanceof Stripe.errors.StripeRateLimitError) {
    return new StripePortalError(
      "Too many requests, please try again later",
      "portal_rate_limited",
      429,
    );
  }

  if (error instanceof Stripe.errors.StripeConnectionError) {
    return new StripePortalError(
      "Billing portal request timed out",
      "portal_timeout",
      504,
    );
  }

  return new StripePortalError(
    "Unable to create billing portal session",
    "portal_unavailable",
    502,
  );
}
