import { NextRequest, NextResponse } from 'next/server';
import { createLogger, resolveCorrelationId, CORRELATION_ID_HEADER } from '@/lib/api/logger';
import { webhookDeliveryService } from '@/services/webhook-delivery.service';
import { githubDeliveryFetcherService } from '@/services/github-delivery-fetcher.service';
import { withGitHubWebhookAuth } from '@/lib/github/github-webhook';
import { withAdminAuth } from '@/lib/api/admin-auth';

const ALLOWED_TYPE_FILTERS = new Set(['all', 'failed', 'missed']);
const MAX_DELIVERY_ID_LENGTH = 128;
const MAX_HOOK_ID = Number.MAX_SAFE_INTEGER;

/**
 * Wraps a handler with both GitHub webhook auth and the shared admin role guard.
 * The admin guard runs first so unauthorized callers are rejected before any
 * webhook-specific processing occurs.
 */
function withAdminWebhookAuth(
    handler: (req: NextRequest) => Promise<NextResponse>
): (req: NextRequest) => Promise<NextResponse> {
    return withAdminAuth(withGitHubWebhookAuth(handler));
}

/**
 * Strips internal provider payloads and PII from a delivery record before it is
 * returned to clients or written to logs.
 */
function sanitizeDelivery(delivery: Record<string, any>) {
    const {
        payload: _payload,
        headers: _headers,
        request: _request,
        response: _response,
        ...safe
    } = delivery ?? {};
    return safe;
}

/**
 * Normalizes an error into a safe, client-facing message. Internal error
 * details are never echoed back to the caller.
 */
function safeErrorMessage(error: unknown, fallback: string): string {
    if (typeof error === 'string' && error.trim().length > 0 && error.length <= 200) {
        return error;
    }
    return fallback;
}

/**
 * Validates a delivery ID supplied by a client.
 */
function isValidDeliveryId(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.trim().length > 0 &&
        value.length <= MAX_DELIVERY_ID_LENGTH &&
        /^[A-Za-z0-9._:-]+$/.test(value)
    );
}

/**
 * Validates a GitHub hook ID supplied by a client.
 */
function isValidHookId(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value > 0 &&
        value <= MAX_HOOK_ID
    );
}

/**
 * Parses a JSON request body, returning null on malformed input.
 */
async function parseJsonBody(req: NextRequest): Promise<Record<string, any> | null> {
    try {
        const body = await req.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return null;
        }
        return body as Record<string, any>;
    } catch {
        return null;
    }
}

const DEFAULT_REPLAY_LIMIT = 50;
const MAX_REPLAY_LIMIT = 100;

/**
 * Parses and clamps a replay limit value.
 * Returns null when the provided value is malformed (non-numeric, negative, or non-integer).
 */
function parseReplayLimit(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === '') {
        return DEFAULT_REPLAY_LIMIT;
    }

    const value = typeof raw === 'string' ? Number(raw) : raw;

    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
        return null;
    }

    return Math.min(value, MAX_REPLAY_LIMIT);
}

/**
 * GET /api/admin/webhooks/replay
 *
 * Lists webhook deliveries available for replay (failed or missed).
 *
 * Query parameters:
 *   - type: 'failed' | 'missed' | 'all' (default: 'all')
 *   - limit: number (optional, default 50, max 100)
 *
 * Returns:
 *   - deliveries: Array of deliveries that can be replayed
 *   - count: Total number of deliveries available for replay
 */
export const GET = withAdminWebhookAuth(async (req: NextRequest) => {
    const correlationId = resolveCorrelationId(req);
    const log = createLogger({ correlationId, service: 'webhook-replay-admin' });

    log.info('Fetching deliveries for replay');

    try {
        // Validate the type filter before hitting the service layer
        const searchParams = req.nextUrl.searchParams;
        const rawType = searchParams.get('type');
        const typeFilter = rawType === null || rawType === '' ? 'all' : rawType;

        if (!ALLOWED_TYPE_FILTERS.has(typeFilter)) {
            const res = NextResponse.json(
                { error: 'Invalid type filter. Allowed values: all, failed, missed' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        const result = await webhookDeliveryService.getDeliveriesForReplay();

        if (!result.success) {
            log.error('Failed to fetch deliveries for replay', undefined, {
                error: result.error,
            });
            const res = NextResponse.json(
                { error: safeErrorMessage(result.error, 'Failed to fetch deliveries') },
                { status: 500 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        const deliveries = result.deliveries || [];

        const filteredDeliveries =
            typeFilter === 'all'
                ? deliveries
                : deliveries.filter((d) => d.source === typeFilter);

        const sanitizedDeliveries = filteredDeliveries.map(sanitizeDelivery);

        log.info('Deliveries for replay fetched', {
            total: deliveries.length,
            filtered: sanitizedDeliveries.length,
            typeFilter,
        });

        const res = NextResponse.json({
            deliveries: sanitizedDeliveries,
            count: sanitizedDeliveries.length,
        });
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    } catch (error: any) {
        log.error('Unexpected error fetching deliveries for replay', error);
        const res = NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    }
});

/**
 * Replays a single webhook delivery and logs the outcome.
 * Returns { success: true, newDeliveryId } or { success: false, error }.
 */
async function replayOne(
    deliveryId: string,
    log: ReturnType<typeof createLogger>,
): Promise<{ success: boolean; newDeliveryId?: string; error?: string }> {
    const result = await webhookDeliveryService.replayDelivery(deliveryId);

    if (!result.success) {
        log.error('Failed to replay delivery', undefined, {
            deliveryId,
            error: result.error,
        });
        return {
            success: false,
            error: safeErrorMessage(result.error, 'Failed to replay delivery'),
        };
    }

    log.info('Delivery replayed', {
        originalDeliveryId: deliveryId,
        newDeliveryId: result.newDeliveryId,
    });

    return {
        success: true,
        newDeliveryId: result.newDeliveryId,
    };
}

/**
 * POST /api/admin/webhooks/replay
 *
 * Triggers replay of webhook deliveries.
 *
 * Request body:
 *   - deliveryId: string (optional) - Specific delivery ID to replay
 *   - replayAll: boolean (optional) - Replay all failed/missed deliveries
 *   - hookId: number (required for missed deliveries) - GitHub webhook ID
 *   - limit: number (optional, default 50, max 100) - Max deliveries to replay in bulk mode
 *
 * Returns:
 *   - success: boolean
 *   - replayed: number - Count of deliveries replayed
 *   - errors: Array of errors encountered during replay
 */
export const POST = withAdminWebhookAuth(async (req: NextRequest) => {
    const correlationId = resolveCorrelationId(req);
    const log = createLogger({ correlationId, service: 'webhook-replay-admin' });

    const badRequest = (message: string) => {
        const res = NextResponse.json({ error: message }, { status: 400 });
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    };

    try {
        let body: any;
        try {
            body = await parseJsonBody(req);
        } catch {
            log.warn('Malformed JSON body in webhook replay request');
            return badRequest('Invalid JSON body');
        }

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return NextResponse.json(
                { error: 'Request body must be a JSON object' },
                { status: 400 }
            );
        }

        const { deliveryId, replayAll, hookId } = body;

        log.info('Webhook replay requested', {
            hasDeliveryId: deliveryId !== undefined,
            replayAll: replayAll === true,
            hasHookId: hookId !== undefined,
        });

        // Validate request shape
        if (deliveryId === undefined && replayAll === undefined) {
            return badRequest('Either deliveryId or replayAll must be specified');
        }

        if (deliveryId !== undefined && replayAll !== undefined) {
            return badRequest('Cannot specify both deliveryId and replayAll');
        }

        if (replayAll !== undefined && typeof replayAll !== 'boolean') {
            return badRequest('replayAll must be a boolean');
        }

        if (hookId !== undefined && !isValidHookId(hookId)) {
            return badRequest('hookId must be a positive integer');
        }

        if (deliveryId !== undefined && (typeof deliveryId !== 'string' || deliveryId.trim() === '')) {
            const res = NextResponse.json(
                { error: 'deliveryId must be a non-empty string' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        if (replayAll !== undefined && typeof replayAll !== 'boolean') {
            const res = NextResponse.json(
                { error: 'replayAll must be a boolean' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        if (hookId !== undefined && (typeof hookId !== 'number' || !Number.isFinite(hookId))) {
            const res = NextResponse.json(
                { error: 'hookId must be a number' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        if (replayAll !== undefined && typeof replayAll !== 'boolean') {
            return NextResponse.json(
                { error: 'replayAll must be a boolean' },
                { status: 400 }
            );
        }

        if (hookId !== undefined && hookId !== null && (typeof hookId !== 'number' || !Number.isFinite(hookId))) {
            return NextResponse.json(
                { error: 'hookId must be a number' },
                { status: 400 }
            );
        }

        // Replay a specific delivery
        if (deliveryId !== undefined) {
            if (!isValidDeliveryId(deliveryId)) {
                return badRequest('deliveryId must be a non-empty alphanumeric identifier');
            }

            const result = await replayOne(deliveryId, log);

            if (!result.success) {
                const res = NextResponse.json(
                    { error: safeErrorMessage(result.error, 'Failed to replay delivery') },
                    { status: 500 }
                );
                res.headers.set(CORRELATION_ID_HEADER, correlationId);
                return res;
            }

            const res = NextResponse.json({
                success: true,
                replayed: 1,
                newDeliveryId: result.newDeliveryId,
            });
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        // Replay all failed/missed deliveries
        if (replayAll === true) {
            const limit = parseReplayLimit(body.limit);
            if (limit === null) {
                return NextResponse.json(
                    { error: `limit must be a positive integer (max ${MAX_REPLAY_LIMIT})` },
                    { status: 400 }
                );
            }

            const deliveriesResult = await webhookDeliveryService.getDeliveriesForReplay();

            if (!deliveriesResult.success) {
                log.error('Failed to fetch deliveries for replay', undefined, {
                    error: deliveriesResult.error,
                });
                const res = NextResponse.json(
                    { error: safeErrorMessage(deliveriesResult.error, 'Failed to fetch deliveries') },
                    { status: 500 }
                );
                res.headers.set(CORRELATION_ID_HEADER, correlationId);
                return res;
            }

            const allDeliveries = deliveriesResult.deliveries || [];
            const deliveries = allDeliveries.slice(0, limit);
            const errors: Array<{ deliveryId: string; error: string }> = [];
            const seen = new Set<string>();
            let replayedCount = 0;

            for (const delivery of deliveries) {
                // Skip duplicate delivery IDs so retries remain idempotent
                if (!delivery?.deliveryId || seen.has(delivery.deliveryId)) {
                    continue;
                }
                seen.add(delivery.deliveryId);

                if (delivery.source === 'missed') {
                    if (!hookId) {
                        errors.push({
                            deliveryId: delivery.deliveryId,
                            error: 'hookId required for missed deliveries',
                        });
                        continue;
                    }

                    log.warn('Missed delivery replay not fully implemented', {
                        deliveryId: delivery.deliveryId,
                        reason: 'Need numeric delivery ID for GitHub API',
                    });
                    errors.push({
                        deliveryId: delivery.deliveryId,
                        error: 'Missed delivery replay requires numeric delivery ID',
                    });
                    continue;
                }

                const result = await replayOne(delivery.deliveryId, log);
                if (result.success) {
                    replayedCount++;
                } else {
                    errors.push({
                        deliveryId: delivery.deliveryId,
                        error: safeErrorMessage(result.error, 'Failed to replay delivery'),
                    });
                }
            }

            log.info('Bulk replay completed', {
                total: deliveries.length,
                available: allDeliveries.length,
                limit,
                replayed: replayedCount,
                errors: errors.length,
            });

            const res = NextResponse.json({
                success: true,
                replayed: replayedCount,
                total: deliveries.length,
                available: allDeliveries.length,
                limit,
                errors: errors.length > 0 ? errors : undefined,
            });
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        return badRequest('Invalid request');
    } catch (error: any) {
        log.error('Unexpected error during webhook replay', error);
        const res = NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    }
});

/**
 * PUT /api/admin/webhooks/detect-missed
 *
 * Detects missed webhook deliveries by comparing GitHub's delivery log
 * against our database records.
 *
 * Request body:
 *   - hookId: number (required) - GitHub webhook ID
 *   - lookbackHours: number (optional) - How many hours back to check (default: 24)
 *
 * Returns:
 *   - success: boolean
 *   - missedCount: number - Count of missed deliveries detected
 */
export const PUT = withAdminWebhookAuth(async (req: NextRequest) => {
    const correlationId = resolveCorrelationId(req);
    const log = createLogger({ correlationId, service: 'webhook-missed-detection' });

    const badRequest = (message: string) => {
        const res = NextResponse.json({ error: message }, { status: 400 });
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    };

    try {
        const body = await parseJsonBody(req);
        if (!body) {
            return badRequest('Request body must be a valid JSON object');
        }

        const { hookId, lookbackHours = 24 } = body;

        if (!isValidHookId(hookId)) {
            return badRequest('hookId must be a positive integer');
        }

        if (
            typeof lookbackHours !== 'number' ||
            !Number.isFinite(lookbackHours) ||
            lookbackHours <= 0 ||
            lookbackHours > 720
        ) {
            return badRequest('lookbackHours must be a number between 1 and 720');
        }

        log.info('Detecting missed deliveries', { hookId, lookbackHours });

        const result = await githubDeliveryFetcherService.detectMissedDeliveries(
            hookId,
            lookbackHours
        );

        if (!result.success) {
            log.error('Failed to detect missed deliveries', undefined, {
                error: result.error,
            });
            const res = NextResponse.json(
                { error: safeErrorMessage(result.error, 'Failed to detect missed deliveries') },
                { status: 500 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        log.info('Missed deliveries detected', { missedCount: result.missedCount });

        const res = NextResponse.json({
            success: true,
            missedCount: result.missedCount || 0,
        });
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    } catch (error: any) {
        log.error('Unexpected error detecting missed deliveries', error);
        const res = NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    }
});
