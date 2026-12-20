/**
 * Unit tests for AnalyticsService — page view recording
 * Feature: write-unit-tests-for-analytics-service-page-view-record
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AnalyticsService, escapeCsvCell } from './analytics.service';

// ── Supabase mock ─────────────────────────────────────────────────────────────

const mockInsert = vi.fn();
const mockFrom = vi.fn();
const mockCreateServiceClient = vi.fn(() => ({ from: mockFrom }));

// System metric writes use the service_role client (RLS-bypassing, see migration 041).
vi.mock('@supabase/supabase-js', () => ({
    createClient: (...args: unknown[]) => mockCreateServiceClient(...args),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeInsertChain(result: { error: any } = { error: null }) {
    const chain = { insert: mockInsert };
    mockInsert.mockResolvedValue(result);
    mockFrom.mockReturnValue(chain);
    return chain;
}

describe('AnalyticsService — recordPageView', () => {
    let service: AnalyticsService;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
        process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
        service = new AnalyticsService();
    });

    it('inserts a page_view record for a valid deployment ID', async () => {
        makeInsertChain();

        await service.recordPageView('deploy-123');

        expect(mockFrom).toHaveBeenCalledWith('deployment_analytics');
        expect(mockInsert).toHaveBeenCalledWith({
            deployment_id: 'deploy-123',
            metric_type: 'page_view',
            metric_value: 1,
        });
    });

    it('records multiple page views independently', async () => {
        makeInsertChain();

        await service.recordPageView('deploy-abc');
        await service.recordPageView('deploy-abc');
        await service.recordPageView('deploy-abc');

        expect(mockInsert).toHaveBeenCalledTimes(3);
        expect(mockInsert).toHaveBeenNthCalledWith(1, expect.objectContaining({ deployment_id: 'deploy-abc' }));
        expect(mockInsert).toHaveBeenNthCalledWith(2, expect.objectContaining({ deployment_id: 'deploy-abc' }));
        expect(mockInsert).toHaveBeenNthCalledWith(3, expect.objectContaining({ deployment_id: 'deploy-abc' }));
    });

    it('records page views for different deployment IDs separately', async () => {
        makeInsertChain();

        await service.recordPageView('deploy-1');
        await service.recordPageView('deploy-2');

        expect(mockInsert).toHaveBeenCalledWith(expect.objectContaining({ deployment_id: 'deploy-1' }));
        expect(mockInsert).toHaveBeenCalledWith(expect.objectContaining({ deployment_id: 'deploy-2' }));
    });

    it('always inserts metric_value of 1 per page view', async () => {
        makeInsertChain();

        await service.recordPageView('deploy-xyz');

        expect(mockInsert).toHaveBeenCalledWith(
            expect.objectContaining({ metric_type: 'page_view', metric_value: 1 })
        );
    });

    it('does not throw when supabase returns an error (fire-and-forget)', async () => {
        makeInsertChain({ error: { message: 'insert failed' } });

        // recordPageView does not throw on insert error — it is fire-and-forget
        await expect(service.recordPageView('deploy-bad')).resolves.toBeUndefined();
    });

    it('does not throw for an invalid (empty string) deployment ID', async () => {
        makeInsertChain();

        await expect(service.recordPageView('')).resolves.toBeUndefined();
        expect(mockInsert).toHaveBeenCalledWith(
            expect.objectContaining({ deployment_id: '' })
        );
    });
});

describe('AnalyticsService — system metric writes use service_role', () => {
    const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
        process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    });

    afterEach(() => {
        process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
        process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey;
    });

    it('records an uptime check through the service_role client without a user session', async () => {
        makeInsertChain();
        const service = new AnalyticsService();

        await service.recordUptimeCheck('deploy-up', true);

        expect(mockCreateServiceClient).toHaveBeenCalledWith(
            'https://example.supabase.co',
            'test-service-role-key',
            expect.any(Object),
        );
        expect(mockFrom).toHaveBeenCalledWith('deployment_analytics');
        expect(mockInsert).toHaveBeenCalledWith({
            deployment_id: 'deploy-up',
            metric_type: 'uptime_check',
            metric_value: 1,
        });
    });

    it('records a down uptime check as metric_value 0', async () => {
        makeInsertChain();
        const service = new AnalyticsService();

        await service.recordUptimeCheck('deploy-down', false);

        expect(mockInsert).toHaveBeenCalledWith(
            expect.objectContaining({ metric_type: 'uptime_check', metric_value: 0 })
        );
    });

    it('records transaction counts through the service_role client', async () => {
        makeInsertChain();
        const service = new AnalyticsService();

        await service.recordTransactionCount('deploy-tx', 7);

        expect(mockCreateServiceClient).toHaveBeenCalledWith(
            'https://example.supabase.co',
            'test-service-role-key',
            expect.any(Object),
        );
        expect(mockInsert).toHaveBeenCalledWith({
            deployment_id: 'deploy-tx',
            metric_type: 'transaction_count',
            metric_value: 7,
        });
    });

    it('throws a non-secret error when service role configuration is missing', async () => {
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        const service = new AnalyticsService();

        await expect(service.recordUptimeCheck('deploy-x', true)).rejects.toThrow(
            'Supabase service role configuration is missing'
        );
        expect(mockInsert).not.toHaveBeenCalled();
    });
});

// ── CSV export — formula injection and escaping ───────────────────────────────

describe('AnalyticsService — exportAnalytics CSV safety', () => {
    const service = new AnalyticsService();

    function mockRows(metricTypes: string[]) {
        vi.spyOn(service as any, 'getAnalytics').mockResolvedValue(
            metricTypes.map((metricType, i) => ({
                id: String(i),
                metricType,
                metricValue: 1,
                recordedAt: new Date('2026-03-01T00:00:00.000Z'),
            }))
        );
    }

    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('returns header-only CSV when there are no rows', async () => {
        mockRows([]);
        expect(await service.exportAnalytics('dep-1')).toBe('Metric Type,Value,Recorded At');
    });

    it('neutralises cells starting with formula characters', async () => {
        mockRows(['=1+1', '+1', '-2', '@SUM(A1)']);
        const lines = (await service.exportAnalytics('dep-1')).split('\n');
        expect(lines[1].startsWith("'=1+1,")).toBe(true);
        expect(lines[2].startsWith("'+1,")).toBe(true);
        expect(lines[3].startsWith("'-2,")).toBe(true);
        expect(lines[4].startsWith("'@SUM(A1),")).toBe(true);
    });

    it('quotes cells containing commas, quotes, or newlines', async () => {
        mockRows(['page,view', 'say "hi"', 'line\nbreak']);
        const csv = await service.exportAnalytics('dep-1');
        expect(csv).toContain('"page,view",1,');
        expect(csv).toContain('"say ""hi""",1,');
        expect(csv).toContain('"line\nbreak",1,');
    });

    it('leaves ordinary values unchanged', async () => {
        mockRows(['page_view']);
        const lines = (await service.exportAnalytics('dep-1')).split('\n');
        expect(lines[1]).toBe('page_view,1,2026-03-01T00:00:00.000Z');
    });
});

describe('escapeCsvCell', () => {
    it.each([
        ['plain', 'plain'],
        ['=1+1', "'=1+1"],
        ['a,b', '"a,b"'],
        ['a"b', '"a""b"'],
        ['', ''],
    ])('escapes %j -> %j', (input, expected) => {
        expect(escapeCsvCell(input)).toBe(expected);
    });
});
