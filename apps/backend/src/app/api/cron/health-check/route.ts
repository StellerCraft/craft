import { NextRequest, NextResponse } from 'next/server';
import { healthMonitorService } from '@/services/health-monitor.service';
import { VercelService } from '@/services/vercel.service';
import { withCronAuth } from '@/lib/api/cron-auth';
import { logger } from '@/lib/api/logger';

/**
 * Cron endpoint to check health of all deployments
 * This should be called periodically (e.g., every 5 minutes) by a cron service
 *
 * Vercel Cron: https://vercel.com/docs/cron-jobs
 * Configure in vercel.json with crons array containing path and schedule.
 */
// Documented execution time budget for a single cron invocation (ms). If the sweep
// exceeds this, it stops and resumes from the persisted cursor on the next run.
// Override with HEALTH_CHECK_BUDGET_MS (used by tests and by platform-specific configs).
const HEALTH_CHECK_PAGE_SIZE = 50;
const JOB_NAME = 'cron/health-check';
const DEFAULT_BUDGET_MS = 60000;
const DEFAULT_PROVIDER_TIMEOUT_MS = 10000;

function parsePositiveInt(value: string | undefined, fallback: number): number {
    if (!value) return fallback;
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveBudgetMs(): number {
    const raw = process.env.HEALTH_CHECK_BUDGET_MS;
    if (raw === undefined || raw === '') {
        return DEFAULT_BUDGET_MS;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        logger.warn('Invalid HEALTH_CHECK_BUDGET_MS; falling back to default', {
            job: JOB_NAME,
            budgetMs: DEFAULT_BUDGET_MS,
        });
        return DEFAULT_BUDGET_MS;
    }
    return Math.floor(parsed);
}

function isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as { name?: string; code?: string; message?: string };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
    if (e.code === 'ETIMEDOUT' || e.code === 'ECONNABORTED') return true;
    return typeof e.message === 'string' && /timeout|timed out/i.test(e.message);
}

function isMissingProjectError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as { code?: string; status?: number; message?: string };
    if (e.code === 'PROJECT_NOT_FOUND' || e.code === 'MISSING_PROJECT') return true;
    if (e.status === 404) return true;
    return (
        typeof e.message === 'string' &&
        /project.*(not found|missing)|missing project/i.test(e.message)
    );
}

async function withProviderTimeout<T>(
    operation: () => Promise<T>,
    timeoutMs: number
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            operation(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    const err = new Error('Provider request timed out');
                    err.name = 'TimeoutError';
                    reject(err);
                }, timeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function handleHealthCheck(req: NextRequest) {
    try {
        logger.info('Running health check for all deployments', {
            job: JOB_NAME,
        });
        const startedAt = Date.now();
        const HEALTH_CHECK_BUDGET_MS = resolveBudgetMs();
        const PROVIDER_TIMEOUT_MS = parsePositiveInt(
            process.env.HEALTH_CHECK_PROVIDER_TIMEOUT_MS,
            DEFAULT_PROVIDER_TIMEOUT_MS
        );

        // Resume from the last persisted cursor so a previously truncated run continues
        // where it left off instead of restarting from the top.
        let cursor: string | null = await healthMonitorService.getCheckpoint();
        let allResults: Array<{
            deploymentId: string;
            isHealthy: boolean;
            responseTime: number;
        }> = [];
        let budgetExceeded = false;
        let completed = false;
        let truncated = false;

        do {
            const page = await withProviderTimeout(
                () =>
                    healthMonitorService.checkAllDeploymentsPaged({
                        cursor,
                        limit: HEALTH_CHECK_PAGE_SIZE,
                    }),
                PROVIDER_TIMEOUT_MS
            );
            allResults = allResults.concat(page.results);
            // Persist progress *before* checking the budget, so a run that is killed
            // mid-page by the platform will resume from the last fully completed page.
            cursor = page.nextCursor;
            await healthMonitorService.saveCheckpoint(cursor);

            if (Date.now() - startedAt > HEALTH_CHECK_BUDGET_MS) {
                budgetExceeded = true;
                truncated = true;
                logger.warn(
                    'Health-check budget exceeded; resuming from cursor on next invocation',
                    {
                        job: JOB_NAME,
                        checkedCount: allResults.length,
                        budgetMs: HEALTH_CHECK_BUDGET_MS,
                    }
                );
                break;
            }
        } while (cursor);

        completed = !budgetExceeded && !cursor;

        const unhealthyCount = allResults.filter((r) => !r.isHealthy).length;

        logger.info('Health check complete', {
            job: JOB_NAME,
            totalChecked: allResults.length,
            unhealthyCount,
            completed,
            truncated,
        });

        // A truncated sweep must not report a fully healthy state: surface the
        // partial status so callers/monitors do not treat an incomplete run as
        // a clean bill of health.
        return NextResponse.json({
            success: true,
            completed,
            partial: !completed,
            totalChecked: allResults.length,
            unhealthyCount,
            truncated,
            results: allResults,
            vercelCircuitState: new VercelService().breaker.currentState,
        });
    } catch (error: any) {
        if (isMissingProjectError(error)) {
            logger.warn('Health check skipped: deployment project is missing', {
                job: JOB_NAME,
            });
            return NextResponse.json(
                {
                    success: false,
                    error: 'Deployment project not found',
                    retryable: false,
                },
                { status: 404 }
            );
        }
        if (isTimeoutError(error)) {
            logger.warn('Health check provider timed out; will retry on next invocation', {
                job: JOB_NAME,
            });
            return NextResponse.json(
                { error: 'Health check provider timed out', retryable: true },
                { status: 504 }
            );
        }
        logger.error('Error running health check cron', {
            job: JOB_NAME,
            error: error?.message || String(error),
        });
        return NextResponse.json(
            { error: error?.message || 'Health check failed' },
            { status: 500 }
        );
    }
}

export const GET = withCronAuth(handleHealthCheck);
