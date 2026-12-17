import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/api/with-auth';
import { validateCustomizationConfig } from '@/lib/customization/validate';

/**
 * POST /api/customization/validate
 * Validates a customization config payload without persisting it.
 * Returns { valid, errors } — stable contract for preview and deployment consumers.
 *
 * Status codes:
 * - 200: config is valid ({ valid: true, errors: [] })
 * - 400: request body is not valid JSON
 * - 401/403: unauthenticated or unauthorized (handled by withAuth)
 * - 422: config is invalid ({ valid: false, errors: [...] })
 * - 500: unexpected server error (sanitized, no internal details leaked)
 */
export const POST = withAuth(async (req: NextRequest) => {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json(
            { valid: false, errors: [{ path: '', message: 'Invalid JSON body' }] },
            { status: 400 },
        );
    }

    try {
        const result = validateCustomizationConfig(body);
        return NextResponse.json(result, { status: result.valid ? 200 : 422 });
    } catch {
        return NextResponse.json(
            { valid: false, errors: [{ path: '', message: 'Unable to validate customization config' }] },
            { status: 500 },
        );
    }
});