const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/**
 * Returns `value` when it is a valid hex colour (#rgb, #rrggbb or #rrggbbaa),
 * otherwise returns `fallback`. Used to keep untrusted branding colours from
 * breaking out of the injected <style> block.
 */
export function safeColor(value: string | undefined | null, fallback: string): string {
  if (typeof value !== "string") {
    return fallback;
  }

  const trimmed = value.trim();
  return HEX_COLOR_PATTERN.test(trimmed) ? trimmed : fallback;
}

/**
 * Stellar assets support at most 7 decimal places (stroops). Reserve precision
 * values outside of this range cannot be represented on-chain and would cause
 * rounding drift when computing reserves.
 */
export const MIN_RESERVE_PRECISION = 0;
export const MAX_RESERVE_PRECISION = 7;
export const DEFAULT_RESERVE_PRECISION = 7;

const RESERVE_PRECISION_PATTERN = /^\d+$/;

/**
 * Parses a reserve precision configuration value deterministically.
 *
 * Accepts a number or a numeric string (trimmed). Returns `fallback` when the
 * value is missing, empty, malformed, non-finite, or outside the supported
 * range [MIN_RESERVE_PRECISION, MAX_RESERVE_PRECISION]. Never throws and never
 * includes the raw input in any error output, so untrusted configuration
 * cannot leak into logs or responses.
 */
export function safeReservePrecision(
  value: string | number | undefined | null,
  fallback: number = DEFAULT_RESERVE_PRECISION,
): number {
  const safeFallback = normalizeFallbackPrecision(fallback);

  if (value === undefined || value === null) {
    return safeFallback;
  }

  let parsed: number;

  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      return safeFallback;
    }
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || !RESERVE_PRECISION_PATTERN.test(trimmed)) {
      return safeFallback;
    }
    parsed = Number(trimmed);
  } else {
    return safeFallback;
  }

  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < MIN_RESERVE_PRECISION ||
    parsed > MAX_RESERVE_PRECISION
  ) {
    return safeFallback;
  }

  return parsed;
}

/**
 * Validates a reserve precision value and returns a discriminated result so
 * callers can surface a clear, non-sensitive error message when configuration
 * is malformed instead of silently falling back.
 */
export type ReservePrecisionResult =
  | { ok: true; value: number }
  | { ok: false; error: string };

export function validateReservePrecision(
  value: string | number | undefined | null,
): ReservePrecisionResult {
  if (value === undefined || value === null) {
    return { ok: false, error: "Reserve precision is required." };
  }

  let parsed: number;

  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return { ok: false, error: "Reserve precision must not be empty." };
    }
    if (!RESERVE_PRECISION_PATTERN.test(trimmed)) {
      return { ok: false, error: "Reserve precision must be a whole number." };
    }
    parsed = Number(trimmed);
  } else {
    return { ok: false, error: "Reserve precision has an unsupported type." };
  }

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return { ok: false, error: "Reserve precision must be a whole number." };
  }

  if (parsed < MIN_RESERVE_PRECISION || parsed > MAX_RESERVE_PRECISION) {
    return {
      ok: false,
      error: `Reserve precision must be between ${MIN_RESERVE_PRECISION} and ${MAX_RESERVE_PRECISION}.`,
    };
  }

  return { ok: true, value: parsed };
}

function normalizeFallbackPrecision(fallback: number): number {
  if (
    typeof fallback === "number" &&
    Number.isFinite(fallback) &&
    Number.isInteger(fallback) &&
    fallback >= MIN_RESERVE_PRECISION &&
    fallback <= MAX_RESERVE_PRECISION
  ) {
    return fallback;
  }
  return DEFAULT_RESERVE_PRECISION;
}