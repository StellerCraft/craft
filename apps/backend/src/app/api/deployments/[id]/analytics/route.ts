import { NextRequest, NextResponse } from 'next/server';
import { withDeploymentAuth } from '@/lib/api/with-auth';
import { analyticsService } from '@/services/analytics.service';

const EMPTY_ANALYTICS: unknown[] = [];
const EMPTY_SUMMARY = {
    totalRequests: 0,
    totalErrors: 0,
    avgLatencyMs: 0,
    errorRate: 0,
    periodStart: null as string | null,
    periodEnd: null as string | null,
};

function parseDateParam(value: string | null, field: string): { date?: Date; error?: string } {
    if (value === null || value.trim() === '') {
        return {};
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
        return { error: `Invalid ${field} query parameter` };
    }
    return { date: parsed };
}

function isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as { name?: string; code?: string; message?: string };
    if (e.name === 'TimeoutError' || e.code === 'ETIMEDOUT' || e.code === 'ABORT_ERR') {
        return true;
    }
    return typeof e.message === 'string' && /timeout|timed out/i.test(e.message);
}

function isDeniedError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as { status?: number; statusCode?: number; code?: string; name?: string };
    const status = e.status ?? e.statusCode;
    if (status === 401 || status === 403) return true;
    if (e.code === 'FORBIDDEN' || e.code === 'UNAUTHORIZED') return true;
    return e.name === 'ForbiddenError' || e.name === 'UnauthorizedError';
}

export const GET = withDeploymentAuth(async (req: NextRequest, { params, log, correlationId }) => {
    const searchParams = req.nextUrl.searchParams;
    const metricType = searchParams.get('metricType') || undefined;

    const startResult = parseDateParam(searchParams.get('startDate'), 'startDate');
    if (startResult.error) {
        return NextResponse.json(
            { error: startResult.error, correlationId },
            { status: 400 }
        );
    }

    const endResult = parseDateParam(searchParams.get('endDate'), 'endDate');
    if (endResult.error) {
        return NextResponse.json(
            { error: endResult.error, correlationId },
            { status: 400 }
        );
    }

    const startDate = startResult.date;
    const endDate = endResult.date;

    if (startDate && endDate && startDate.getTime() > endDate.getTime()) {
        return NextResponse.json(
            { error: 'startDate must be before or equal to endDate', correlationId },
            { status: 400 }
        );
    }

    try {
        const [analytics, summary] = await Promise.all([
            analyticsService.getAnalytics(params.id, metricType, startDate, endDate),
            analyticsService.getAnalyticsSummary(params.id),
        ]);

        const normalizedAnalytics = Array.isArray(analytics) ? analytics : EMPTY_ANALYTICS;
        const normalizedSummary = summary && typeof summary === 'object' ? summary : EMPTY_SUMMARY;

        return NextResponse.json({
            analytics: normalizedAnalytics,
            summary: normalizedSummary,
        });
    } catch (error: unknown) {
        if (isDeniedError(error)) {
            log.warn('Analytics access denied', { deploymentId: params.id, correlationId });
            return NextResponse.json(
                { error: 'Forbidden', correlationId },
                { status: 403 }
            );
        }

        if (isTimeoutError(error)) {
            log.error('Analytics request timed out', error, { deploymentId: params.id, correlationId });
            return NextResponse.json(
                { error: 'Analytics request timed out', correlationId },
                { status: 504 }
            );
        }

        log.error('Failed to get analytics', error, { deploymentId: params.id, correlationId });
        return NextResponse.json(
            { error: 'Failed to get analytics', correlationId },
            { status: 500 }
        );
    }
});