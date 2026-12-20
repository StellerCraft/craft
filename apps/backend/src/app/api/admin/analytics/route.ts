import { NextRequest, NextResponse } from 'next/server';
import { withRole } from '@/lib/api/with-role';
import { createClient } from '@/lib/supabase/server';

const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 1000;

function parsePositiveInt(value: string | null, fallback: number, max: number): number {
    if (value === null || value.trim() === '') return fallback;
    if (!/^\d+$/.test(value.trim())) return fallback;
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(parsed, max);
}

function parseIsoDate(value: string | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    const date = new Date(trimmed);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString();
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
 *   limit      integer 1..1000 (optional, default 1000)
 *   offset     integer >= 0 (optional, default 0)
 */
export const GET = withRole('admin', async (req: NextRequest) => {
    const { searchParams } = req.nextUrl;
    const metricType = searchParams.get('metricType') ?? undefined;
    const startDateRaw = searchParams.get('startDate') ?? undefined;
    const endDateRaw = searchParams.get('endDate') ?? undefined;

    const startDate = parseIsoDate(startDateRaw);
    const endDate = parseIsoDate(endDateRaw);

    if (startDate === null || endDate === null) {
        return NextResponse.json(
            { error: 'Invalid date parameter' },
            { status: 400 }
        );
    }

    if (startDate && endDate && startDate > endDate) {
        return NextResponse.json(
            { error: 'startDate must be before or equal to endDate' },
            { status: 400 }
        );
    }

    const limitParam = searchParams.get('limit');
    const offsetParam = searchParams.get('offset');

    if (limitParam !== null && !/^\d+$/.test(limitParam.trim())) {
        return NextResponse.json(
            { error: 'Invalid limit parameter' },
            { status: 400 }
        );
    }
    if (offsetParam !== null && !/^\d+$/.test(offsetParam.trim())) {
        return NextResponse.json(
            { error: 'Invalid offset parameter' },
            { status: 400 }
        );
    }

    const limit = parsePositiveInt(limitParam, DEFAULT_LIMIT, MAX_LIMIT);
    const offset = parsePositiveInt(offsetParam, 0, Number.MAX_SAFE_INTEGER);

    const supabase = createClient();

    let query = supabase
        .from('deployment_analytics')
        .select('metric_type, metric_value, recorded_at, deployment_id', { count: 'exact' });

    if (metricType) query = query.eq('metric_type', metricType);
    if (startDate) query = query.gte('recorded_at', startDate);
    if (endDate) query = query.lte('recorded_at', endDate);

    const { data, error, count } = await query
        .order('recorded_at', { ascending: false })
        .order('deployment_id', { ascending: true })
        .range(offset, offset + limit - 1);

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

    const rows = data ?? [];
    const total = typeof count === 'number' ? count : rows.length;
    const hasMore = offset + rows.length < total;

    return NextResponse.json({
        total,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + rows.length : null,
        aggregates: totals,
        rows,
    });
});
