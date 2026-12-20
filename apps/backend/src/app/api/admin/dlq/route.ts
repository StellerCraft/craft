import { NextRequest, NextResponse } from 'next/server';
import { withRole } from '@/lib/api/with-role';
import { webhookDLQ, type DLQEntry } from '@/lib/webhook-dlq/dead-letter-queue';
import { jobQueueService, type DLQRecord } from '@/services/job-queue.service';
import { redactSensitiveData } from '@/lib/security/redact';

// ── Query validation ──────────────────────────────────────────────────────────

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

interface ParsedListQuery {
    limit: number;
    offset: number;
}

/**
 * Parse and validate pagination query params. Returns null when the input is
 * malformed so the caller can respond with a consistent 400.
 */
function parseListQuery(req: NextRequest): ParsedListQuery | null {
    const params = req.nextUrl.searchParams;
    const rawLimit = params.get('limit');
    const rawOffset = params.get('offset');

    let limit = DEFAULT_LIMIT;
    if (rawLimit !== null) {
        if (!/^\d+$/.test(rawLimit)) return null;
        limit = Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) return null;
    }

    let offset = 0;
    if (rawOffset !== null) {
        if (!/^\d+$/.test(rawOffset)) return null;
        offset = Number(rawOffset);
        if (!Number.isSafeInteger(offset) || offset < 0) return null;
    }

    return { limit, offset };
}

/**
 * Recursively redact an entry (including nested `raw` payloads) so secrets,
 * tokens, PII, and internal provider payloads never leave the server.
 */
function sanitizeEntry(entry: UnifiedDLQEntry): UnifiedDLQEntry {
    return redactSensitiveData(entry) as UnifiedDLQEntry;
}

/**
 * Combined Dead-Letter Queue View
 *
 * This endpoint aggregates both DLQ sources into a single response so that
 * operators get a unified view of all work that has permanently failed and
 * needs manual intervention:
 *
 *   - source: "webhook_dlq"
 *       In-memory store backed by webhookDLQ (dead-letter-queue.ts).
 *       Populated by Stripe and GitHub webhook deliveries that exhaust retries.
 *       Surfaced individually at: GET /api/admin/webhooks/dlq
 *
 *   - source: "job_dlq"
 *       Supabase-backed store (table: job_dlq).
 *       Populated by background jobs (JobQueueService) that exhaust max_attempts.
 *       No dedicated single-source route exists yet.
 *
 * Related endpoints:
 *   GET /api/admin/webhooks/dlq   – webhook-only DLQ (in-memory)
 *   POST /api/admin/webhooks/dlq  – reprocess a single webhook DLQ entry
 *   GET /api/admin/webhooks/replay – list deliveries available for replay
 *   POST /api/admin/webhooks/replay – trigger delivery replay
 */

// ── Unified entry shape ───────────────────────────────────────────────────────

export interface UnifiedDLQEntry {
    /** Discriminator: which underlying store this entry came from. */
    source: 'webhook_dlq' | 'job_dlq';
    id: string;
    /** Human-readable description of the work that failed. */
    jobType: string;
    /** ISO-8601 timestamp when the entry was created/captured. */
    createdAt: string;
    /** Number of attempts made before the entry was moved to the DLQ. */
    attempts: number;
    /** Last known failure reason. */
    failureReason: string;
    /** Whether manual reprocessing has been attempted and its outcome. */
    reprocessStatus: 'pending' | 'in_progress' | 'succeeded' | 'failed';
    /** ISO-8601 timestamp of the last reprocessing attempt, if any. */
    reprocessedAt: string | null;
    /** Source-specific metadata preserved verbatim for diagnostics. */
    raw: DLQEntry | DLQRecord;
}

// ── Mappers ───────────────────────────────────────────────────────────────────

function mapWebhookDLQEntry(entry: DLQEntry): UnifiedDLQEntry {
    return {
        source: 'webhook_dlq',
        id: entry.id,
        jobType: `${entry.source}:${entry.eventType}`,
        createdAt: entry.createdAt.toISOString(),
        attempts: entry.attempts,
        failureReason: entry.failureReason,
        reprocessStatus: entry.reprocessStatus ?? 'pending',
        reprocessedAt: entry.reprocessedAt ? entry.reprocessedAt.toISOString() : null,
        raw: entry,
    };
}

function mapJobDLQRecord(record: DLQRecord): UnifiedDLQEntry {
    return {
        source: 'job_dlq',
        id: record.id,
        jobType: record.job_type,
        createdAt: record.created_at,
        attempts: record.attempts,
        failureReason: record.failure_reason,
        reprocessStatus: record.reprocess_status,
        reprocessedAt: record.reprocessed_at ?? null,
        raw: record,
    };
}

// ── Tenant filter helpers ─────────────────────────────────────────────────────

const MAX_TENANT_FILTER_LENGTH = 128;

/**
 * Parse and validate the optional `tenantId` query parameter.
 *
 * Returns `{ ok: true, tenantId }` where `tenantId` is `null` when the filter
 * was not supplied, or `{ ok: false }` when the value is malformed (empty,
 * whitespace-only, or exceeding the maximum length).
 */
function parseTenantFilter(
    req: NextRequest
): { ok: true; tenantId: string | null } | { ok: false } {
    const raw = req.nextUrl.searchParams.get('tenantId');
    if (raw === null) {
        return { ok: true, tenantId: null };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_TENANT_FILTER_LENGTH) {
        return { ok: false };
    }
    return { ok: true, tenantId: trimmed };
}

/**
 * Extract the tenant identifier associated with a webhook DLQ entry, if any.
 * Webhook entries may carry a tenantId on the raw payload metadata.
 */
function getWebhookEntryTenantId(entry: DLQEntry): string | null {
    const candidate = (entry as unknown as { tenantId?: unknown }).tenantId;
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

/**
 * Extract the tenant identifier associated with a job DLQ record, if any.
 */
function getJobRecordTenantId(record: DLQRecord): string | null {
    const candidate = (record as unknown as { tenant_id?: unknown }).tenant_id;
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

// ── Route handler ─────────────────────────────────────────────────────────────

/**
 * GET /api/admin/dlq
 *
 * Returns a combined view of all DLQ entries from both sources, sorted
 * by createdAt descending (most recent failures first).
 *
 * Optional query parameters:
 *   limit    – maximum number of entries to return (1-500, default 100).
 *   offset   – number of entries to skip (>= 0, default 0).
 *   tenantId – restrict results to entries belonging to the given tenant.
 *              Malformed values (empty/whitespace/too long) return 400.
 *
 * Response shape:
 * {
 *   total: number,
 *   limit: number,
 *   offset: number,
 *   bySource: { webhook_dlq: number, job_dlq: number },
 *   entries: UnifiedDLQEntry[],
 *   _links: {
 *     webhookDlq:    "/api/admin/webhooks/dlq",
 *     webhookReplay: "/api/admin/webhooks/replay"
 *   }
 * }
 */
export const GET = withRole('admin', async (req: NextRequest) => {
    const query = parseListQuery(req);
    if (!query) {
        return NextResponse.json(
            { error: 'Invalid query parameters. limit must be 1-500 and offset must be >= 0.' },
            { status: 400 }
        );
    }

    const tenantFilter = parseTenantFilter(req);
    if (!tenantFilter.ok) {
        return NextResponse.json(
            { error: 'Invalid tenantId filter' },
            { status: 400 }
        );
    }
    const tenantId = tenantFilter.tenantId;

    // Collect webhook DLQ entries (synchronous, in-memory)
    let webhookEntries: UnifiedDLQEntry[] = webhookDLQ
        .list()
        .map(mapWebhookDLQEntry);

    // Collect job DLQ entries (async, Supabase-backed)
    let jobEntries: UnifiedDLQEntry[] = [];
    try {
        const records = await jobQueueService.listDLQ();
        jobEntries = records.map(mapJobDLQRecord);
    } catch (err: any) {
        // Surface the error as a partial response rather than failing the whole
        // request — the webhook DLQ is still valid and useful.
        // Never log raw provider payloads or secrets; redact before logging.
        const safeMessage = redactSensitiveData(err?.message ?? 'unknown error');
        console.error('[admin/dlq] Failed to fetch job DLQ entries:', safeMessage);
    }

    // Apply tenant filter consistently across both sources.
    if (tenantId !== null) {
        webhookEntries = webhookEntries.filter(
            (entry) => getWebhookEntryTenantId(entry.raw as DLQEntry) === tenantId
        );
        jobEntries = jobEntries.filter(
            (entry) => getJobRecordTenantId(entry.raw as DLQRecord) === tenantId
        );
    }

    const sorted = [...webhookEntries, ...jobEntries].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    const total = sorted.length;
    const entries = sorted
        .slice(query.offset, query.offset + query.limit)
        .map(sanitizeEntry);

    return NextResponse.json({
        total,
        limit: query.limit,
        offset: query.offset,
        bySource: {
            webhook_dlq: webhookEntries.length,
            job_dlq: jobEntries.length,
        },
        entries,
        _links: {
            webhookDlq: '/api/admin/webhooks/dlq',
            webhookReplay: '/api/admin/webhooks/replay',
        },
    });
});
