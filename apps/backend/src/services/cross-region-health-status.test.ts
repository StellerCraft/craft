import { describe, expect, it, vi } from 'vitest';
import { HealthMonitorService } from './health-monitor.service';

const mockFrom = vi.fn();
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ from: mockFrom }) }));
vi.mock('./analytics.service', () => ({ analyticsService: { recordUptimeCheck: vi.fn() } }));

describe('cross-region health status summary behavior', () => {
    it('reports a healthy aggregate when pool metrics are within thresholds', async () => {
        const service = new HealthMonitorService();
        const status = await service.getSystemHealth();

        expect(status.status).toBe('healthy');
        expect(status.timestamp).toEqual(expect.any(Number));
        expect(status.poolMetrics).toMatchObject({
            activeConnections: expect.any(Number),
            idleConnections: expect.any(Number),
            totalConnections: expect.any(Number),
        });
    });

    it('marks aggregate status degraded when the connection pool exceeds its utilization threshold', async () => {
        const service = new HealthMonitorService();
        vi.spyOn(service, 'getPoolMetrics').mockReturnValue({
            activeConnections: 9,
            idleConnections: 1,
            waitQueueLength: 0,
            totalConnections: 10,
            utilizationPercent: 90,
            averageWaitTimeMs: 0,
        });

        const status = await service.getSystemHealth();
        expect(status.status).toBe('degraded');
        expect(status.poolMetrics.utilizationPercent).toBe(90);
    });

    it('retains unhealthy deployment results in the cross-region sweep output', async () => {
        const service = new HealthMonitorService();
        vi.spyOn(service, 'checkDeploymentHealth').mockImplementation(async (deploymentId) => ({
            isHealthy: deploymentId === 'region-a',
            responseTime: deploymentId === 'region-a' ? 80 : 0,
            statusCode: deploymentId === 'region-a' ? 200 : null,
            error: deploymentId === 'region-a' ? null : 'Region unavailable',
        }));
        const chain: any = {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({
                data: [{ id: 'region-a' }, { id: 'region-b' }],
                error: null,
            }),
        };
        mockFrom.mockReturnValue(chain);

        const result = await service.checkAllDeploymentsPaged({ limit: 2, concurrency: 2 });
        expect(result.results).toEqual([
            { deploymentId: 'region-a', isHealthy: true, responseTime: 80 },
            { deploymentId: 'region-b', isHealthy: false, responseTime: 0 },
        ]);
    });
});
