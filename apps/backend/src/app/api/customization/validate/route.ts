import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/api/with-auth';
import { validateCustomizationConfig } from '@/lib/customization/validate';

const MAX_BODY_BYTES = 256 * 1024;
const VALIDATION_TIMEOUT_MS = 10_000;

/**
 * Normalizes any thrown value into a safe, deterministic error payload.
 * Never leaks stack traces, provider payloads, credentials, or PII.
 */
function normalizeError(err: unknown): { code: string; message: string; status: number } {
    if (err instanceof Error) {
        const name = err.name || '';
        const message = err.message || '';
        if (name === 'AbortError' || name === 'TimeoutError' || /timeout|timed out/i.test(message)) {
            return { code: 'VALIDATION_TIMEOUT', message: 'Validation timed out', status: 504 };
        }
        if (/unauthorized|forbidden|denied|permission/i.test(message)) {
            return { code: 'ACCESS_DENIED', message: 'Access denied', status: 403 };
        }
        if (/invalid|malformed|unexpected token|json/i.test(message)) {
            return { code: 'INVALID_INPUT', message: 'Invalid customization payload', status: 400 };
        }
    }
    return { code: 'VALIDATION_FAILED', message: 'Unable to validate customization config', status: 500 };
}

/**
 * POST /api/customization/validate
 * Validates a customization config payload without persisting it.
 * Returns { valid, errors } — stable contract for preview and deployment consumers.
 *
 * Status codes:
 * - 200: config is valid ({ valid: true, errors: [] })
 * - 400: request body is not valid JSON
 * - 401/403: unauthenticated or unauthorized (handled by withAuth)
 * - 413: request body exceeds maximum allowed size
 * - 422: config is invalid ({ valid: false, errors: [...] })
 * - 500: unexpected server error (sanitized, no internal details leaked)
 * - 504: validation timed out
 */
export const POST = withAuth(async (req: NextRequest) => {
    let raw: string;
    try {
        raw = await req.text();
    } catch {
        return NextResponse.json(
            { valid: false, errors: [{ code: 'INVALID_INPUT', message: 'Unable to read request body' }] },
            { status: 400 },
        );
    }

    if (raw.length > MAX_BODY_BYTES) {
        return NextResponse.json(
            { valid: false, errors: [{ code: 'PAYLOAD_TOO_LARGE', message: 'Customization payload too large' }] },
            { status: 413 },
        );
    }

    if (raw.trim().length === 0) {
        return NextResponse.json(
            { valid: false, errors: [{ code: 'EMPTY_BODY', message: 'Request body is required' }] },
            { status: 400 },
        );
    }

    let body: unknown;
    try {
        body = JSON.parse(raw);
    } catch {
        return NextResponse.json(
            { valid: false, errors: [{ code: 'INVALID_JSON', message: 'Invalid JSON' }] },
            { status: 400 },
        );
    }

    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return NextResponse.json(
            { valid: false, errors: [{ code: 'INVALID_INPUT', message: 'Customization payload must be an object' }] },
            { status: 400 },
        );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VALIDATION_TIMEOUT_MS);

    try {
        const result = await Promise.resolve(validateCustomizationConfig(body));
        if (controller.signal.aborted) {
            const normalized = normalizeError(new Error('Validation timed out'));
            return NextResponse.json(
                { valid: false, errors: [{ code: normalized.code, message: normalized.message }] },
                { status: normalized.status },
            );
        }
        return NextResponse.json(result, { status: result.valid ? 200 : 422 });
    } catch (err) {
        const normalized = normalizeError(err);
        return NextResponse.json(
            { valid: false, errors: [{ code: normalized.code, message: normalized.message }] },
            { status: normalized.status },
        );
    } finally {
        clearTimeout(timer);
    }
});
