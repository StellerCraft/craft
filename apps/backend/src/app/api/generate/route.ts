import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/api/with-auth';
import { templateGeneratorService } from '@/services/template-generator.service';

/**
 * POST /api/generate
 *
 * Accepts a GenerationRequest and returns a GenerationResultWithMetadata.
 * Requires authentication via withAuth middleware.
 *
 * Request body: { templateId: string, customization: CustomizationConfig, outputPath: string }
 *
 * Responses:
 *   200 — GenerationResultWithMetadata (success: true)
 *   400 — Empty or malformed request payload
 *   401 — Unauthorized (no valid session)
 *   422 — Validation or generation failure (success: false)
 *   499 — Request cancelled by the client (aborted signal)
 *   500 — Unexpected server error
 *
 * Cancellation:
 *   The request's AbortSignal is threaded into the generator service so that
 *   in-flight work is released when the client disconnects. Aborts are treated
 *   as a distinct, non-error outcome: no error is logged and the response is
 *   marked as aborted rather than reported as a server failure.
 *
 * Feature: template-generator-entrypoint
 * Issue branch: fix/generate-route-cancellation
 */

const ABORTED_STATUS = 499;

function isAbortError(err: unknown): boolean {
    if (!err || typeof err !== 'object') {
        return false;
    }
    const name = (err as { name?: unknown }).name;
    return name === 'AbortError';
}

function isValidBody(body: unknown): body is Record<string, unknown> {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return false;
    }
    const record = body as Record<string, unknown>;
    if (Object.keys(record).length === 0) {
        return false;
    }
    return (
        typeof record.templateId === 'string' &&
        record.templateId.trim().length > 0 &&
        typeof record.outputPath === 'string' &&
        record.outputPath.trim().length > 0 &&
        record.customization !== null &&
        typeof record.customization === 'object' &&
        !Array.isArray(record.customization)
    );
}

export const POST = withAuth(async (req: NextRequest) => {
    const signal = req.signal;

    if (signal.aborted) {
        return NextResponse.json(
            { success: false, aborted: true, error: 'Request cancelled' },
            { status: ABORTED_STATUS },
        );
    }

    let body: unknown;
    try {
        body = await req.json();
    } catch (err: unknown) {
        if (signal.aborted || isAbortError(err)) {
            return NextResponse.json(
                { success: false, aborted: true, error: 'Request cancelled' },
                { status: ABORTED_STATUS },
            );
        }
        return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    if (signal.aborted) {
        return NextResponse.json(
            { success: false, aborted: true, error: 'Request cancelled' },
            { status: ABORTED_STATUS },
        );
    }

    if (!isValidBody(body)) {
        return NextResponse.json(
            { error: 'Invalid request body: templateId, customization, and outputPath are required' },
            { status: 400 },
        );
    }

    try {
        const result = await templateGeneratorService.generate(body, { signal });

        if (signal.aborted) {
            return NextResponse.json(
                { success: false, aborted: true, error: 'Request cancelled' },
                { status: ABORTED_STATUS },
            );
        }

        if (!result.success) {
            return NextResponse.json(result, { status: 422 });
        }

        return NextResponse.json(result, { status: 200 });
    } catch (err: unknown) {
        if (signal.aborted || isAbortError(err)) {
            return NextResponse.json(
                { success: false, aborted: true, error: 'Request cancelled' },
                { status: ABORTED_STATUS },
            );
        }

        const message = err instanceof Error ? err.message : 'Internal server error';
        return NextResponse.json({ error: message }, { status: 500 });
    }
});