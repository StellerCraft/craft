import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockApplyRetentionPolicy = vi.fn();
vi.mock('@/services/analytics.service', () => ({ analyticsService: { applyRetentionPolicy: mockApplyRetentionPolicy } }));

const makeRequest = () => new NextRequest('http://localhost/api/cron/purge-analytics');

describe('analytics retention configuration behavior', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        delete process.env.ANALYTICS_RETENTION_DAYS;
        delete process.env.CRON_SECRET;
        mockApplyRetentionPolicy.mockResolvedValue(0);
    });
    afterEach(() => {
        delete process.env.ANALYTICS_RETENTION_DAYS;
        delete process.env.CRON_SECRET;
    });

    it('uses the default retention window when configuration is empty', async () => {
        const { GET } = await import('./route');
        await GET(makeRequest());
        expect(mockApplyRetentionPolicy).toHaveBeenCalledWith(90);
    });

    it('uses a configured positive retention window', async () => {
        process.env.ANALYTICS_RETENTION_DAYS = '45';
        const { GET } = await import('./route');
        await GET(makeRequest());
        expect(mockApplyRetentionPolicy).toHaveBeenCalledWith(45);
    });

    it('skips purge when retention is explicitly disabled', async () => {
        process.env.ANALYTICS_RETENTION_DAYS = '0';
        const { GET } = await import('./route');
        const response = await GET(makeRequest());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deleted: 0, skipped: true });
        expect(mockApplyRetentionPolicy).not.toHaveBeenCalled();
    });

    it('does not expose a provider error stack in its response', async () => {
        mockApplyRetentionPolicy.mockRejectedValue(new Error('database failed'));
        const { GET } = await import('./route');
        const response = await GET(makeRequest());
        const body = await response.json();
        expect(response.status).toBe(500);
        expect(body).toHaveProperty('error');
        expect(body).not.toHaveProperty('stack');
    });
});
