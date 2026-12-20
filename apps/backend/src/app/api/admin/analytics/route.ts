import { NextRequest, NextResponse } from 'next/server';
import { withRole } from '@/lib/api/with-role';
import { createClient } from '@/lib/supabase/server';

const MAX_METRIC_TYPE_LENGTH = 100;

function parseIsoDate(value: string): Date | null {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * GET /api/admin/analytics
 *
 * Aggregate platform analytics across all deployments. Admin role required.
 *
 * Query params:
 *   startDate  ISO 8601 date (optional)
 *   endDate    ISO 8601 date (optional)
 *   metricType string (optional)
 */
export const GET = withRole('admin', async (req: NextRequest) => {
    const { searchParams } = req.nextUrl;
    const metricType = searchParams.get('metricType') ?? undefined;
    const startDateRaw = searchParams.get('startDate') ?? undefined;
    const endDateRaw = searchParams.get('endDate') ?? undefined;

    if (metricType !== undefined && (metricType.trim() === '' || metricType.length > MAX_METRIC_TYPE_LENGTH)) {
        return NextResponse.json(
            { error: 'Invalid metricType parameter' },
            { status: 400 }
        );
    }

    let startDate: Date | undefined;
    if (startDateRaw !== undefined) {
        const parsed = parseIsoDate(startDateRaw);
        if (!parsed) {
            return NextResponse.json(
                { error: 'Invalid startDate parameter' },
                { status: 400 }
            );
        }
        startDate = parsed;
    }

    let endDate: Date | undefined;
    if (endDateRaw !== undefined) {
        const parsed = parseIsoDate(endDateRaw);
        if (!parsed) {
            return NextResponse.json(
                { error: 'Invalid endDate parameter' },
                { status: 400 }
            );
        }
        endDate = parsed;
    }

    if (startDate && endDate && startDate.getTime() > endDate.getTime()) {
        return NextResponse.json(
            { error: 'startDate must be before or equal to endDate' },
            { status: 400 }
        );
    }

    const supabase = createClient();

    let query = supabase
        .from('deployment_analytics')
        .select('metric_type, metric_value, recorded_at, deployment_id');

    if (metricType) query = query.eq('metric_type', metricType);
    if (startDate) query = query.gte('recorded_at', startDate.toISOString());
    if (endDate) query = query.lte('recorded_at', endDate.toISOString());

    let data: Array<{
        metric_type: string;
        metric_value: number;
        recorded_at: string;
        deployment_id: string | null;
    }> | null = null;
    let error: { message?: string } | null = null;

    if (error) {
        console.error('Failed to fetch admin analytics', { code: error.code });
        return NextResponse.json(
            { error: 'Failed to fetch analytics' },
            { status: 500 }
        );
    }

    if (error) {
        return NextResponse.json(
            { error: 'Failed to fetch analytics' },
            { status: 500 }
        );
    }

    const rows = data ?? [];

    if (rows.length === 0) {
        return NextResponse.json({
            total: 0,
            aggregates: {},
            rows: [],
        });
    }

    const totals: Record<string, number> = {};
    for (const row of data ?? []) {
        const value = typeof row.metric_value === 'number' && Number.isFinite(row.metric_value)
            ? row.metric_value
            : 0;
        totals[row.metric_type] = (totals[row.metric_type] ?? 0) + value;
    }

    return NextResponse.json({
        total: rows.length,
        aggregates: totals,
        rows,
    });
});
