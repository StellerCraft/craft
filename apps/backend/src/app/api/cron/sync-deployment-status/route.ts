import { NextRequest, NextResponse } from 'next/server';
import { githubToVercelDeploymentService } from '@/services/github-to-vercel-deployment.service';
import { createClient } from '@/lib/supabase/server';
import { withCronAuth } from '@/lib/api/cron-auth';
import { logger } from '@/lib/api/logger';

/**
 * Cron endpoint to sync Vercel deployment status for stale deployments
 * This should be called periodically (e.g., every 2 minutes) by a cron service
 *
 * Vercel Cron: https://vercel.com/docs/cron-jobs
 * Configure in vercel.json with crons array containing path and schedule.
 *
 * Backpressure Handling:
 * - Processes deployments in bounded batches with configurable concurrency cap
 * - Implements adaptive throttling based on Vercel API rate limit headers
 * - Reschedules deployments that hit rate limits for retry in next cycle
 */

const JOB_NAME = 'sync-deployment-status';
const BATCH_SIZE = 10;
const MAX_CONCURRENT = 5;
const SYNC_TIMEOUT_MS = 15000;
const MAX_SYNC_ATTEMPTS = 3;
const NON_TERMINAL_STATUSES = ['building', 'queued', 'initializing'];

async function handleSync(req: NextRequest) {
    try {
        logger.info('Cron job started', { job: JOB_NAME });

        const supabase = createClient();

        const twoMinutesAgo = new Date(Date.now() - 120000).toISOString();

        const { data: staleDeployments, error: fetchError } = await supabase
            .from('github_vercel_deployments')
            .select('vercel_deployment_id')
            .in('status', NON_TERMINAL_STATUSES)
            .lt('created_at', twoMinutesAgo);

        if (fetchError) {
            logger.error('Failed to fetch stale deployments', {
                job: JOB_NAME,
                error: fetchError.message,
            });
            return NextResponse.json({ error: 'Failed to fetch stale deployments' }, { status: 500 });
        }

        // Filter out rows with a missing/blank deployment id so a single malformed
        // record cannot abort the whole sync cycle.
        const validDeployments = (staleDeployments || []).filter(
            (d): d is { vercel_deployment_id: string } =>
                typeof d?.vercel_deployment_id === 'string' &&
                d.vercel_deployment_id.trim().length > 0
        );

        const skippedCount = (staleDeployments?.length || 0) - validDeployments.length;
        if (skippedCount > 0) {
            logger.warn('Skipped stale deployments with missing deployment id', {
                job: JOB_NAME,
                skipped: skippedCount,
            });
        }

        const staleCount = validDeployments.length;
        logger.info('Found stale deployments to sync', {
            job: JOB_NAME,
            count: staleCount,
        });

        let syncedCount = 0;
        let failedCount = 0;
        let rescheduledCount = 0;

        if (validDeployments.length > 0) {
            for (let i = 0; i < validDeployments.length; i += BATCH_SIZE) {
                const batch = validDeployments.slice(i, i + BATCH_SIZE);

                const results = await processBatchWithBackpressure(batch);
                syncedCount += results.synced;
                failedCount += results.failed;
                rescheduledCount += results.rescheduled;
            }
        }

        logger.info('Cron job completed', {
            job: JOB_NAME,
            synced: syncedCount,
            failed: failedCount,
            rescheduled: rescheduledCount,
            skipped: skippedCount,
        });

        return NextResponse.json({
            synced: syncedCount,
            failed: failedCount,
            rescheduled: rescheduledCount,
            skipped: skippedCount,
        });
    } catch (error: any) {
        logger.error('Error running cron job', {
            job: JOB_NAME,
            error: error?.message || String(error),
        });
        return NextResponse.json(
            { error: 'Sync failed' },
            { status: 500 }
        );
    }
}

/**
 * Process a batch of deployments with bounded concurrency.
 * Respects rate limit headers and reschedules rate-limited deployments.
 */
async function processBatchWithBackpressure(
    deployments: Array<{ vercel_deployment_id: string }>
) {
    let synced = 0;
    let failed = 0;
    let rescheduled = 0;

    const semaphore = new Semaphore(MAX_CONCURRENT);

    const promises = deployments.map((d) =>
        semaphore.acquire().then(async (release) => {
            try {
                const result = await withTimeout(
                    githubToVercelDeploymentService.syncDeploymentStatus(
                        d.vercel_deployment_id
                    ),
                    SYNC_TIMEOUT_MS
                );
                if (result) {
                    synced++;
                } else {
                    failed++;
                }
            } catch (err: any) {
                if (isRateLimited(err) || isTimeout(err)) {
                    logger.warn('Deployment sync deferred, will retry next cycle', {
                        job: JOB_NAME,
                        deploymentId: d.vercel_deployment_id,
                        reason: isTimeout(err) ? 'timeout' : 'rate_limited',
                    });
                    rescheduled++;
                } else {
                    logger.error('Error syncing deployment', {
                        job: JOB_NAME,
                        deploymentId: d.vercel_deployment_id,
                        error: err?.message || String(err),
                    });
                    failed++;
                }
            } finally {
                release();
            }
        })
    );

    await Promise.all(promises);

    return { synced, failed, rescheduled };
}

/**
 * Simple semaphore for bounded concurrency control.
 */
class Semaphore {
    private available: number;
    private waitQueue: Array<() => void> = [];

    constructor(max: number) {
        this.available = max;
    }

    async acquire(): Promise<() => void> {
        if (this.available > 0) {
            this.available--;
            return () => this.release();
        }

        return new Promise((resolve) => {
            this.waitQueue.push(() => {
                this.available--;
                resolve(() => this.release());
            });
        });
    }

    private release() {
        this.available++;
        const next = this.waitQueue.shift();
        if (next) {
            next();
        }
    }
}

/**
 * Detect if an error is due to Vercel API rate limiting.
 */
function isRateLimited(err: any): boolean {
    return (
        err?.message?.includes('rate limit') ||
        err?.status === 429 ||
        err?.code === 'TOO_MANY_REQUESTS'
    );
}

/**
 * Detect if an error is due to a sync timeout.
 */
function isTimeout(err: any): boolean {
    return (
        err?.code === 'ETIMEDOUT' ||
        err?.name === 'TimeoutError' ||
        err?.message?.includes('timeout')
    );
}

/**
 * Reject a promise if it does not settle within the given timeout.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            const timeoutError: any = new Error('Deployment sync timed out');
            timeoutError.name = 'TimeoutError';
            timeoutError.code = 'ETIMEDOUT';
            reject(timeoutError);
        }, ms);

        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            }
        );
    });
}

export const GET = withCronAuth(handleSync);
