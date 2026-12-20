import { NextRequest, NextResponse } from 'next/server';
import { withRole } from '@/lib/api/with-role';
import { createClient } from '@/lib/supabase/server';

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

    const parseDate = (value: string | undefined): Date | null | 'invalid' => {
        if (value === undefined) return null;
        const trimmed = value.trim();
        if (!trimmed) return 'invalid';
        const parsed = new Date(trimmed);
        if (Number.isNaN(parsed.getTime())) return 'invalid';
        return parsed;
    };

    const startDate = parseDate(startDateRaw);
    const endDate = parseDate(endDateRaw);

    if (startDate === 'invalid' || endDate === 'invalid') {
        return NextResponse.json(
            { error: 'Invalid date parameter. Expected ISO 8601 date.' },
            { status: 400 }
        );
    }

    if (startDate && endDate && startDate.getTime() > endDate.getTime()) {
        return NextResponse.json(
            { error: 'startDate must be before or equal to endDate.' },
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

    try {
        const result = await query.order('recorded_at', { ascending: false }).limit(1000);
        data = result.data;
        error = result.error;
    } catch {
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
    for (const row of rows) {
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
