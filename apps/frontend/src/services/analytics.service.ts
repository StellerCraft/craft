import { createClient } from '@/lib/supabase/server';

/**
 * Typed error codes for analytics service failures.
 * These are safe to surface to callers and logs (no provider payloads or PII).
 */
export type AnalyticsErrorCode =
    | 'MALFORMED_RESPONSE'
    | 'ACCESS_DENIED'
    | 'TIMEOUT'
    | 'RETRYABLE'
    | 'UNKNOWN';

/**
 * Sanitized, typed error thrown by the analytics service.
 * Never includes raw provider payloads, credentials, or PII.
 */
export class AnalyticsServiceError extends Error {
    readonly code: AnalyticsErrorCode;
    readonly retryable: boolean;

    constructor(code: AnalyticsErrorCode, message: string, retryable = false) {
        super(message);
        this.name = 'AnalyticsServiceError';
        this.code = code;
        this.retryable = retryable;
    }
}

export interface AnalyticsRecord {
    id: string;
    metricType: string;
    metricValue: number;
    recordedAt: Date;
}

export interface AnalyticsSummary {
    totalPageViews: number;
    uptimePercentage: number;
    totalTransactions: number;
    lastChecked: Date | null;
}

const EMPTY_SUMMARY: AnalyticsSummary = {
    totalPageViews: 0,
    uptimePercentage: 0,
    totalTransactions: 0,
    lastChecked: null,
};

interface PostgrestErrorLike {
    code?: string | null;
    message?: string | null;
    status?: number | null;
}

/**
 * Classify a Supabase/Postgrest error into a sanitized, typed error.
 * Avoids leaking raw provider messages or payloads.
 */
function toAnalyticsError(error: PostgrestErrorLike | null | undefined): AnalyticsServiceError {
    const code = (error?.code ?? '').toString();
    const status = typeof error?.status === 'number' ? error.status : undefined;
    const rawMessage = (error?.message ?? '').toLowerCase();

    // Access denied / authorization failures
    if (
        status === 401 ||
        status === 403 ||
        code === '42501' || // insufficient_privilege
        code === 'PGRST301' || // JWT / permission error
        rawMessage.includes('permission denied') ||
        rawMessage.includes('not authorized') ||
        rawMessage.includes('row-level security')
    ) {
        return new AnalyticsServiceError(
            'ACCESS_DENIED',
            'Access to analytics data was denied.',
            false
        );
    }

    // Timeout failures
    if (
        status === 408 ||
        status === 504 ||
        code === '57014' || // query_canceled (statement timeout)
        code === 'PGRST504' ||
        rawMessage.includes('timeout') ||
        rawMessage.includes('timed out')
    ) {
        return new AnalyticsServiceError(
            'TIMEOUT',
            'Analytics request timed out.',
            true
        );
    }

    // Retryable transient failures
    if (
        status === 429 ||
        (status !== undefined && status >= 500) ||
        code === 'PGRST000' ||
        code === 'PGRST001' ||
        rawMessage.includes('connection') ||
        rawMessage.includes('temporarily unavailable') ||
        rawMessage.includes('too many requests')
    ) {
        return new AnalyticsServiceError(
            'RETRYABLE',
            'Analytics service is temporarily unavailable.',
            true
        );
    }

    return new AnalyticsServiceError(
        'UNKNOWN',
        'Failed to load analytics data.',
        false
    );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidDate(value: unknown): value is Date {
    return value instanceof Date && !Number.isNaN(value.getTime());
}

/**
 * Validate and normalize a single analytics row from the provider payload.
 * Returns null when the row is malformed so callers can decide how to handle it.
 */
function normalizeAnalyticsRow(row: unknown): AnalyticsRecord | null {
    if (!isPlainObject(row)) {
        return null;
    }

    const { id, metric_type, metric_value, recorded_at } = row;

    if (typeof id !== 'string' || id.length === 0) {
        return null;
    }
    if (typeof metric_type !== 'string' || metric_type.length === 0) {
        return null;
    }
    if (typeof metric_value !== 'number' || !Number.isFinite(metric_value)) {
        return null;
    }
    if (typeof recorded_at !== 'string' && !(recorded_at instanceof Date)) {
        return null;
    }

    const recordedAt = new Date(recorded_at as string | Date);
    if (!isValidDate(recordedAt)) {
        return null;
    }

    return {
        id,
        metricType: metric_type,
        metricValue: metric_value,
        recordedAt,
    };
}

function normalizeMetricValue(row: unknown): number | null {
    if (!isPlainObject(row)) {
        return null;
    }
    const value = row.metric_value;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }
    return value;
}

export class AnalyticsService {
    /**
     * Record a page view for a deployment
     */
    async recordPageView(deploymentId: string): Promise<void> {
        const supabase = createClient();

        const { error } = await supabase.from('deployment_analytics').insert({
            deployment_id: deploymentId,
            metric_type: 'page_view',
            metric_value: 1,
        });

        if (error) {
            throw toAnalyticsError(error);
        }
    }

    /**
     * Record deployment uptime check
     */
    async recordUptimeCheck(
        deploymentId: string,
        isUp: boolean
    ): Promise<void> {
        const supabase = createClient();

        const { error } = await supabase.from('deployment_analytics').insert({
            deployment_id: deploymentId,
            metric_type: 'uptime_check',
            metric_value: isUp ? 1 : 0,
        });

        if (error) {
            throw toAnalyticsError(error);
        }
    }

    /**
     * Record Stellar transaction count
     */
    async recordTransactionCount(
        deploymentId: string,
        count: number
    ): Promise<void> {
        const supabase = createClient();

        const { error } = await supabase.from('deployment_analytics').insert({
            deployment_id: deploymentId,
            metric_type: 'transaction_count',
            metric_value: count,
        });

        if (error) {
            throw toAnalyticsError(error);
        }
    }

    /**
     * Get analytics for a deployment.
     * Returns a deterministic empty array when no data exists.
     * Throws a sanitized AnalyticsServiceError for malformed/denied/timeout/retryable failures.
     */
    async getAnalytics(
        deploymentId: string,
        metricType?: string,
        startDate?: Date,
        endDate?: Date
    ): Promise<AnalyticsRecord[]> {
        const supabase = createClient();

        let query = supabase
            .from('deployment_analytics')
            .select('*')
            .eq('deployment_id', deploymentId)
            .order('recorded_at', { ascending: false });

        if (metricType) {
            query = query.eq('metric_type', metricType);
        }

        if (startDate) {
            query = query.gte('recorded_at', startDate.toISOString());
        }

        if (endDate) {
            query = query.lte('recorded_at', endDate.toISOString());
        }

        const { data, error } = await query;

        if (error) {
            throw toAnalyticsError(error);
        }

        // Deterministic empty result for empty datasets.
        if (data === null || data === undefined) {
            return [];
        }

        if (!Array.isArray(data)) {
            throw new AnalyticsServiceError(
                'MALFORMED_RESPONSE',
                'Analytics response was malformed.',
                false
            );
        }

        if (data.length === 0) {
            return [];
        }

        const normalized: AnalyticsRecord[] = [];
        for (const row of data) {
            const record = normalizeAnalyticsRow(row);
            if (!record) {
                throw new AnalyticsServiceError(
                    'MALFORMED_RESPONSE',
                    'Analytics response contained malformed rows.',
                    false
                );
            }
            normalized.push(record);
        }

        return normalized;
    }

    /**
     * Get aggregated analytics summary.
     * Returns deterministic empty summary when no data exists.
     * Throws a sanitized AnalyticsServiceError for malformed/denied/timeout/retryable failures.
     */
    async getAnalyticsSummary(deploymentId: string): Promise<AnalyticsSummary> {
        const supabase = createClient();

        // Get page views
        const { data: pageViews, error: pageViewsError } = await supabase
            .from('deployment_analytics')
            .select('metric_value')
            .eq('deployment_id', deploymentId)
            .eq('metric_type', 'page_view');

        if (pageViewsError) {
            throw toAnalyticsError(pageViewsError);
        }

        if (pageViews !== null && pageViews !== undefined && !Array.isArray(pageViews)) {
            throw new AnalyticsServiceError(
                'MALFORMED_RESPONSE',
                'Analytics summary response was malformed.',
                false
            );
        }

        let totalPageViews = 0;
        if (Array.isArray(pageViews)) {
            for (const row of pageViews) {
                const value = normalizeMetricValue(row);
                if (value === null) {
                    throw new AnalyticsServiceError(
                        'MALFORMED_RESPONSE',
                        'Analytics summary response contained malformed rows.',
                        false
                    );
                }
                totalPageViews += value;
            }
        }

        // Get uptime checks
        const { data: uptimeChecks, error: uptimeError } = await supabase
            .from('deployment_analytics')
            .select('metric_value, recorded_at')
            .eq('deployment_id', deploymentId)
            .eq('metric_type', 'uptime_check')
            .order('recorded_at', { ascending: false });

        if (uptimeError) {
            throw toAnalyticsError(uptimeError);
        }

        if (uptimeChecks !== null && uptimeChecks !== undefined && !Array.isArray(uptimeChecks)) {
            throw new AnalyticsServiceError(
                'MALFORMED_RESPONSE',
                'Analytics summary response was malformed.',
                false
            );
        }

        let uptimePercentage = 0;
        let lastChecked: Date | null = null;

        if (Array.isArray(uptimeChecks) && uptimeChecks.length > 0) {
            let upCount = 0;
            for (const row of uptimeChecks) {
                const value = normalizeMetricValue(row);
                if (value === null) {
                    throw new AnalyticsServiceError(
                        'MALFORMED_RESPONSE',
                        'Analytics summary response contained malformed rows.',
                        false
                    );
                }
                if (value === 1) {
                    upCount += 1;
                }
            }
            uptimePercentage = (upCount / uptimeChecks.length) * 100;

            const firstRow = uptimeChecks[0];
            if (isPlainObject(firstRow) && firstRow.recorded_at !== undefined) {
                const parsed = new Date(firstRow.recorded_at as string | Date);
                if (!isValidDate(parsed)) {
                    throw new AnalyticsServiceError(
                        'MALFORMED_RESPONSE',
                        'Analytics summary response contained malformed rows.',
                        false
                    );
                }
                lastChecked = parsed;
            }
        }

        // Get transaction count
        const { data: transactions, error: transactionsError } = await supabase
            .from('deployment_analytics')
            .select('metric_value')
            .eq('deployment_id', deploymentId)
            .eq('metric_type', 'transaction_count');

        if (transactionsError) {
            throw toAnalyticsError(transactionsError);
        }

        if (transactions !== null && transactions !== undefined && !Array.isArray(transactions)) {
            throw new AnalyticsServiceError(
                'MALFORMED_RESPONSE',
                'Analytics summary response was malformed.',
                false
            );
        }

        let totalTransactions = 0;
        if (Array.isArray(transactions)) {
            for (const row of transactions) {
                const value = normalizeMetricValue(row);
                if (value === null) {
                    throw new AnalyticsServiceError(
                        'MALFORMED_RESPONSE',
                        'Analytics summary response contained malformed rows.',
                        false
                    );
                }
                totalTransactions += value;
            }
        }

        // Deterministic empty summary when no data exists.
        if (
            totalPageViews === 0 &&
            totalTransactions === 0 &&
            lastChecked === null &&
            uptimePercentage === 0
        ) {
            return { ...EMPTY_SUMMARY };
        }

        return {
            totalPageViews,
            uptimePercentage: Math.round(uptimePercentage * 100) / 100,
            totalTransactions,
            lastChecked,
        };
    }

    /**
     * Export analytics data as CSV
     */
    async exportAnalytics(
        deploymentId: string,
        startDate?: Date,
        endDate?: Date
    ): Promise<string> {
        const analytics = await this.getAnalytics(
            deploymentId,
            undefined,
            startDate,
            endDate
        );

        // Generate CSV
        const headers = ['Metric Type', 'Value', 'Recorded At'];
        const rows = analytics.map((row) => [
            row.metricType,
            row.metricValue.toString(),
            row.recordedAt.toISOString(),
        ]);

        const csv = [
            headers.join(','),
            ...rows.map((row) => row.join(',')),
        ].join('\n');

        return csv;
    }
}

// Export singleton instance
export const analyticsService = new AnalyticsService();