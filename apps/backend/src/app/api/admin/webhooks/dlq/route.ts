import { NextRequest, NextResponse } from 'next/server';
import { withRole } from '@/lib/api/with-role';
import { redactSensitiveData } from '@/lib/security/redact';
import { webhookDLQ } from '@/lib/webhook-dlq/dead-letter-queue';

const MAX_ID_LENGTH = 256;
const REPROCESS_TIMEOUT_MS = 15_000;

/**
 * Fail-closed admin guard shared by every handler in this route.
 *
 * - 401 when there is no authenticated principal
 * - 403 when the principal is authenticated but not an admin
 * - 500 with a generic message for any other auth failure (no error leakage)
 */
function withAdminGuard(
    handler: (req: NextRequest) => Promise<NextResponse>
): (req: NextRequest) => Promise<NextResponse> {
    return async (req: NextRequest) => {
        try {
            return await withRole('admin', handler)(req);
        } catch (error) {
            const status =
                typeof (error as { status?: unknown })?.status === 'number'
                    ? (error as { status: number }).status
                    : undefined;

            if (status === 401) {
                return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
            }
            if (status === 403) {
                return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
            }
            return NextResponse.json({ error: 'Authorization failed' }, { status: 500 });
        }
    };
}

function sanitize<T>(value: T): T {
    return redactSensitiveData(value) as T;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Reprocess timed out')), ms);
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

/**
 * GET /api/admin/webhooks/dlq
 *
 * Lists only the in-memory webhook DLQ entries (Stripe + GitHub webhook
 * delivery failures that exhausted all retry attempts).
 *
 * This endpoint covers ONE of TWO dead-letter queues in the platform:
 *
 *   1. webhook_dlq (this endpoint) — in-memory, populated by
 *      apps/backend/src/lib/webhook-dlq/dead-letter-queue.ts
 *
 *   2. job_dlq — Supabase-backed (table: job_dlq), populated by
 *      apps/backend/src/services/job-queue.service.ts (JobQueueService)
 *
 * For a unified view across both sources use:
 *   GET /api/admin/dlq
 *
 * Related endpoints:
 *   GET  /api/admin/dlq            – combined view of both DLQ sources
 *   POST /api/admin/webhooks/dlq   – reprocess a single entry from this queue
 *   GET  /api/admin/webhooks/replay – list deliveries available for replay
 */
export const GET = withAdminGuard(async (req: NextRequest) => {
    const { searchParams } = new URL(req.url);
    const tenantId = searchParams.get('tenantId');

    if (tenantId !== null && tenantId.trim() === '') {
        return NextResponse.json(
            { error: 'Invalid tenantId filter' },
            { status: 400 }
        );
    }

    const entries = webhookDLQ.list();
    const filtered = tenantId
        ? entries.filter((entry) => {
              const entryTenantId =
                  (entry as unknown as { tenantId?: unknown }).tenantId;
              return entryTenantId === tenantId;
          })
        : entries;

    return NextResponse.json({
        total: filtered.length,
        entries: sanitize(filtered),
        _links: {
            combinedDlq: '/api/admin/dlq',
            webhookReplay: '/api/admin/webhooks/replay',
        },
    });
});

/**
 * POST /api/admin/webhooks/dlq
 * Reprocess a single webhook DLQ entry by id, passed in the request body.
 *
 * This operates on the in-memory webhook DLQ only.
 * To see all DLQ entries (including job_dlq) use GET /api/admin/dlq.
 *
 * Body: { id: string }
 */
export const POST = withAdminGuard(async (req: NextRequest) => {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
        }

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
        }

        const id = (body as Record<string, unknown>).id;
        if (typeof id !== 'string' || id.trim().length === 0) {
            return NextResponse.json({ error: 'Missing required field: id' }, { status: 400 });
        }

    const rawId = (body as Record<string, unknown>).id;
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
        return NextResponse.json({ error: 'Missing required field: id' }, { status: 400 });
    }

        let result: { success: boolean; error?: string };
        try {
            result = await webhookDLQ.reprocess(id);
        } catch {
            return NextResponse.json(
                { error: 'Failed to reprocess DLQ entry' },
                { status: 500 }
            );
        }

        if (!result.success) {
            return NextResponse.json(
                { error: result.error ?? 'Reprocessing failed', entry: webhookDLQ.get(id) },
                { status: 422 }
            );
        }

    const entry = webhookDLQ.get(id);
    if (!entry) {
        return NextResponse.json({ error: 'DLQ entry not found' }, { status: 404 });
    }

    // Idempotent retry: an entry already reprocessed successfully is returned as-is.
    if ((entry as { reprocessed?: boolean }).reprocessed === true) {
        return NextResponse.json({ success: true, entry: sanitize(entry), idempotent: true });
    }

    let result: { success: boolean; error?: string };
    try {
        result = await withTimeout(webhookDLQ.reprocess(id), REPROCESS_TIMEOUT_MS);
    } catch (error) {
        const isTimeout = error instanceof Error && error.message === 'Reprocess timed out';
        return NextResponse.json(
            {
                error: isTimeout ? 'Reprocess timed out' : 'Reprocess failed',
                entry: sanitize(webhookDLQ.get(id)),
            },
            { status: isTimeout ? 504 : 500 }
        );
    }

    if (!result.success) {
        return NextResponse.json(
            {
                error: sanitize(result.error ?? 'Reprocess failed'),
                entry: sanitize(webhookDLQ.get(id)),
            },
            { status: 422 }
        );
    }

    return NextResponse.json({ success: true, entry: sanitize(webhookDLQ.get(id)) });
});
