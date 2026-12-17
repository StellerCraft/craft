import { NextRequest, NextResponse } from 'next/server';
import { createLogger, resolveCorrelationId, CORRELATION_ID_HEADER } from '@/lib/api/logger';
import { webhookDeliveryService } from '@/services/webhook-delivery.service';
import { githubDeliveryFetcherService } from '@/services/github-delivery-fetcher.service';
import { withGitHubWebhookAuth } from '@/lib/github/github-webhook';

/**
 * GET /api/admin/webhooks/replay
 *
 * Lists webhook deliveries available for replay (failed or missed).
 *
 * Query parameters:
 *   - type: 'failed' | 'missed' | 'all' (default: 'all')
 *
 * Returns:
 *   - deliveries: Array of deliveries that can be replayed
 *   - count: Total number of deliveries available for replay
 */
export const GET = withGitHubWebhookAuth(async (req: NextRequest) => {
    const correlationId = resolveCorrelationId(req);
    const log = createLogger({ correlationId, service: 'webhook-replay-admin' });

    log.info('Fetching deliveries for replay');

    try {
        const result = await webhookDeliveryService.getDeliveriesForReplay();

        if (!result.success) {
            log.error('Failed to fetch deliveries for replay', undefined, {
                error: result.error,
            });
            return NextResponse.json(
                { error: result.error || 'Failed to fetch deliveries' },
                { status: 500 }
            );
        }

        const deliveries = result.deliveries || [];

        // Filter by type if specified
        const searchParams = req.nextUrl.searchParams;
        const typeFilter = searchParams.get('type') || 'all';

        const filteredDeliveries =
            typeFilter === 'all'
                ? deliveries
                : deliveries.filter((d) => d.source === typeFilter);

        log.info('Deliveries for replay fetched', {
            total: deliveries.length,
            filtered: filteredDeliveries.length,
            typeFilter,
        });

        const res = NextResponse.json({
            deliveries: filteredDeliveries,
            count: filteredDeliveries.length,
        });
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
    } catch (error: any) {
        log.error('Unexpected error fetching deliveries for replay', error);
        return NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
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
            error: result.error || 'Unknown error',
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
 *
 * Returns:
 *   - success: boolean
 *   - replayed: number - Count of deliveries replayed
 *   - errors: Array of errors encountered during replay
 */
export const POST = withGitHubWebhookAuth(async (req: NextRequest) => {
    const correlationId = resolveCorrelationId(req);
    const log = createLogger({ correlationId, service: 'webhook-replay-admin' });

    try {
        let body: any;
        try {
            body = await req.json();
        } catch {
            log.warn('Malformed JSON body in webhook replay request');
            const res = NextResponse.json(
                { error: 'Invalid JSON body' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            const res = NextResponse.json(
                { error: 'Request body must be a JSON object' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        const { deliveryId, replayAll, hookId } = body;

        log.info('Webhook replay requested', { deliveryId, replayAll, hookId });

        // Validate request
        if (!deliveryId && !replayAll) {
            const res = NextResponse.json(
                { error: 'Either deliveryId or replayAll must be specified' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        if (deliveryId && replayAll) {
            const res = NextResponse.json(
                { error: 'Cannot specify both deliveryId and replayAll' },
                { status: 400 }
            );
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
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

        // Replay a specific delivery
        if (deliveryId) {
            const result = await replayOne(deliveryId, log);

            if (!result.success) {
                const res = NextResponse.json(
                    { error: result.error || 'Failed to replay delivery' },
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
        if (replayAll) {
            const deliveriesResult = await webhookDeliveryService.getDeliveriesForReplay();

            if (!deliveriesResult.success) {
                log.error('Failed to fetch deliveries for replay', undefined, {
                    error: deliveriesResult.error,
                });
                const res = NextResponse.json(
                    { error: deliveriesResult.error || 'Failed to fetch deliveries' },
                    { status: 500 }
                );
                res.headers.set(CORRELATION_ID_HEADER, correlationId);
                return res;
            }

            const deliveries = deliveriesResult.deliveries || [];
            const errors: Array<{ deliveryId: string; error: string }> = [];
            let replayedCount = 0;

            for (const delivery of deliveries) {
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
                        error: result.error || 'Unknown error',
                    });
                }
            }

            log.info('Bulk replay completed', {
                total: deliveries.length,
                replayed: replayedCount,
                errors: errors.length,
            });

            const res = NextResponse.json({
                success: true,
                replayed: replayedCount,
                total: deliveries.length,
                errors: errors.length > 0 ? errors : undefined,
            });
            res.headers.set(CORRELATION_ID_HEADER, correlationId);
            return res;
        }

        const res = NextResponse.json({ error: 'Invalid request' }, { status: 400 });
        res.headers.set(CORRELATION_ID_HEADER, correlationId);
        return res;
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
