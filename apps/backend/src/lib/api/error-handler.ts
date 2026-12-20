/**
 * Centralized error handler for all backend API routes.
 *
 * Maps thrown errors to typed ApiErrorResponse payloads with stable error
 * codes, categories, and correct HTTP status codes. No stack traces are ever
 * included in API responses.
 *
 * Usage:
 *   import { handleApiError } from '@/lib/api/error-handler';
 *   catch (err) { return handleApiError(err, correlationId); }
 */

import { NextResponse } from 'next/server';
import type { ErrorCode, ApiErrorResponse } from '@craft/types';
import { ERROR_CODE_META } from '@craft/types';

// ── Recursive redaction ──────────────────────────────────────────────────────

const REDACTED = '[REDACTED]';

/**
 * Keys whose values must never be serialized into an API error response.
 * Matched case-insensitively against the full key name.
 */
const SENSITIVE_KEY_PATTERN =
    /(pass(word|phrase)?|secret|token|api[-_]?key|private[-_]?key|credential|authorization|cookie|session|ssn|social[-_]?security|credit[-_]?card|card[-_]?number|cvv|cvc|iban|account[-_]?number|phone|email|address|dob|date[-_]?of[-_]?birth|pii)/i;

/** Maximum traversal depth to guard against cyclic or pathological payloads. */
const MAX_REDACT_DEPTH = 8;

function isSensitiveKey(key: string): boolean {
    return SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Recursively redact sensitive values from arbitrary error metadata/details.
 * Handles nested objects, arrays, cycles, and non-serializable values.
 * Never throws — malformed input degrades to a safe placeholder.
 */
export function redactErrorDetails(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
    if (value === null || value === undefined) return value;

    if (typeof value === 'string') {
        // Redact common inline secret shapes (bearer tokens, emails) defensively.
        return value
            .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
            .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, REDACTED);
    }

    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        return value;
    }

    if (typeof value === 'function' || typeof value === 'symbol') {
        return REDACTED;
    }

    if (depth >= MAX_REDACT_DEPTH) {
        return REDACTED;
    }

    if (value instanceof Error) {
        // Never leak stack traces or raw messages from nested errors.
        return { name: value.name, message: redactErrorDetails(value.message, depth + 1, seen) };
    }

    if (value instanceof Date) {
        return value.toISOString();
    }

    if (typeof value === 'object') {
        if (seen.has(value as object)) return REDACTED;
        seen.add(value as object);

        if (Array.isArray(value)) {
            return value.map((item) => redactErrorDetails(item, depth + 1, seen));
        }

        const out: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
            if (isSensitiveKey(key)) {
                out[key] = REDACTED;
            } else {
                out[key] = redactErrorDetails(val, depth + 1, seen);
            }
        }
        return out;
    }

    return REDACTED;
}

function redactDetails(
    details?: Record<string, unknown>,
): Record<string, unknown> | undefined {
    if (!details) return undefined;
    const redacted = redactErrorDetails(details);
    return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
        ? (redacted as Record<string, unknown>)
        : undefined;
}

// ── Typed application errors ─────────────────────────────────────────────────

export class AppError extends Error {
    constructor(
        public readonly code: ErrorCode,
        message: string,
        public readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'AppError';
    }
}

// ── Error → (code, message) heuristics ──────────────────────────────────────

function classifyUnknown(err: unknown): { code: ErrorCode; message: string } {
    if (err instanceof AppError) {
        return { code: err.code, message: err.message };
    }

    if (err instanceof Error) {
        const msg = err.message.toLowerCase();

        // Auth
        if (msg.includes('unauthorized') || msg.includes('unauthenticated')) {
            return { code: 'AUTH_UNAUTHENTICATED', message: 'Authentication required.' };
        }
        if (msg.includes('forbidden')) {
            return { code: 'AUTH_FORBIDDEN', message: 'Access denied.' };
        }

        // GitHub credential errors (re-exported from github-credential.service)
        if (err.constructor?.name === 'GitHubCredentialError') {
            const anyErr = err as any;
            switch (anyErr.code) {
                case 'NOT_CONNECTED':  return { code: 'AUTH_TOKEN_NOT_CONNECTED', message: err.message };
                case 'TOKEN_EXPIRED':  return { code: 'AUTH_TOKEN_EXPIRED',       message: err.message };
                case 'TOKEN_INVALID':  return { code: 'AUTH_TOKEN_INVALID',        message: err.message };
                default:               return { code: 'GITHUB_AUTH_FAILED',         message: err.message };
            }
        }

        // External service signals — require an explicit provider hint before
        // returning provider-specific codes; otherwise fall through to a
        // generic INTERNAL_SERVER_ERROR so unrelated messages are not mislabelled.
        const isRateLimited =
            msg.includes('rate limit') ||
            msg.includes('rate-limit') ||
            /\b429\b/.test(msg);
        if (isRateLimited) {
            if (/\bgithub\b/.test(msg)) return { code: 'GITHUB_RATE_LIMITED', message: err.message };
            if (/\bvercel\b/.test(msg)) return { code: 'VERCEL_RATE_LIMITED',  message: err.message };
            return { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' };
        }
        const isNetworkError =
            /\bnetwork\b/.test(msg) ||
            /\bfetch\b/.test(msg) ||
            msg.includes('econnrefused');
        if (isNetworkError) {
            if (/\bgithub\b/.test(msg)) return { code: 'GITHUB_NETWORK_ERROR', message: 'Could not reach GitHub.' };
            if (/\bvercel\b/.test(msg)) return { code: 'VERCEL_NETWORK_ERROR',  message: 'Could not reach Vercel.' };
            if (/\bstellar\b/.test(msg)) return { code: 'STELLAR_ENDPOINT_UNREACHABLE', message: 'Could not reach Stellar.' };
            return { code: 'INTERNAL_SERVER_ERROR', message: 'A network error occurred.' };
        }
        if (msg.includes('database') || msg.includes('supabase') || msg.includes('postgres')) {
            return { code: 'INTERNAL_DATABASE_ERROR', message: 'A database error occurred.' };
        }
    }

    return { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' };
}

// ── Public helpers ────────────────────────────────────────────────────────────

/**
 * Convert any thrown value into a typed NextResponse with the correct HTTP
 * status code. Stack traces are never included.
 */
export function handleApiError(
    err: unknown,
    correlationId?: string,
): NextResponse<ApiErrorResponse> {
    const { code, message } = classifyUnknown(err);
    const meta = ERROR_CODE_META[code];

    const details = redactDetails(err instanceof AppError ? err.details : undefined);

    const body: ApiErrorResponse = {
        code,
        category: meta.category,
        message: redactErrorDetails(message) as string,
        ...(details && { details }),
        ...(correlationId && { correlationId }),
    };

    return NextResponse.json(body, { status: meta.httpStatus });
}

/**
 * Build a validation error response (400) with field-level details.
 */
export function validationError(
    details: Record<string, unknown>,
    correlationId?: string,
): NextResponse<ApiErrorResponse> {
    const safeDetails = redactDetails(details) ?? {};
    const body: ApiErrorResponse = {
        code: 'VALIDATION_SCHEMA_ERROR',
        category: 'validation',
        message: 'Validation failed.',
        details: safeDetails,
        ...(correlationId && { correlationId }),
    };
    return NextResponse.json(body, { status: 400 });
}

/**
 * Build a 401 Unauthorized response.
 */
export function unauthorizedError(correlationId?: string): NextResponse<ApiErrorResponse> {
    const body: ApiErrorResponse = {
        code: 'AUTH_UNAUTHENTICATED',
        category: 'auth',
        message: 'Authentication required.',
        ...(correlationId && { correlationId }),
    };
    return NextResponse.json(body, { status: 401 });
}

/**
 * Build a 403 Forbidden response. Fail-closed: never echoes caller-supplied
 * details that could leak authorization internals.
 */
export function forbiddenError(correlationId?: string): NextResponse<ApiErrorResponse> {
    const body: ApiErrorResponse = {
        code: 'AUTH_FORBIDDEN',
        category: 'auth',
        message: 'Access denied.',
        ...(correlationId && { correlationId }),
    };
    return NextResponse.json(body, { status: 403 });
}
