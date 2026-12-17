import { NextRequest, NextResponse } from 'next/server';
import { withCronAuth } from '@/lib/api/cron-auth';
import { analyticsAggregationService } from '@/services/analytics-aggregation.service';
import { cronFailureTrackerService } from '@/services/cron-failure-tracker.service';

const JOB_NAME = 'aggregate-analytics';

const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD'] as const;
const DEFAULT_CURRENCY = 'USD';

function normalizeCurrency(raw: string | null): string {
    if (!raw) return DEFAULT_CURRENCY;
    const trimmed = raw.trim().toUpperCase();
    if (!trimmed) return DEFAULT_CURRENCY;
    if (!(SUPPORTED_CURRENCIES as readonly string[]).includes(trimmed)) {
        throw new CurrencyBoundaryError(`Unsupported currency: ${trimmed}`);
    }
    return trimmed;
}

class CurrencyBoundaryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CurrencyBoundaryError';
    }
}

async function handleAggregateAnalytics(req: NextRequest) {
    let currency: string;
    try {
        currency = normalizeCurrency(req.nextUrl.searchParams.get('currency'));
    } catch (error: any) {
        return NextResponse.json(
            { error: error.message || 'Invalid currency parameter' },
            { status: 400 }
        );
    }

    try {
        const [hourly, daily] = await Promise.all([
            analyticsAggregationService.aggregate('1h', { currency }),
            analyticsAggregationService.aggregate('24h', { currency }),
        ]);

        await cronFailureTrackerService.recordSuccess(JOB_NAME);

        return NextResponse.json({
            success: true,
            currency,
            hourly: { bucketsWritten: hourly.bucketsWritten },
            daily:  { bucketsWritten: daily.bucketsWritten },
        });
    } catch (error: any) {
        console.error('Analytics aggregation failed:', error?.message || 'unknown error');
        const errorMessage = error?.message || 'Aggregation failed';
        await cronFailureTrackerService.recordFailure(JOB_NAME, errorMessage);

        return NextResponse.json(
            { error: errorMessage },
            { status: 500 }
        );
    }
}

export const GET = withCronAuth(handleAggregateAnalytics);
