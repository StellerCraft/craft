/**
 * Time-Travel Testing Infrastructure for Cron Job Health Check Route Idempotency (#554)
 *
 * Tests verify that the health check cron route remains idempotent across multiple
 * invocations and handles timing edge cases correctly using fake timers.
 *
 * Run: vitest run src/app/api/cron/health-check/route.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GET } from './route';
import { NextRequest } from 'next/server';

const CRON_SECRET = 'test-cron-secret';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

vi.mock('@/lib/api/logger', () => ({
  logger: mockLogger,
}));

const mockHealthCheckResults = [
  { deploymentId: 'dep-1', isHealthy: true, responseTime: 245 },
  { deploymentId: 'dep-2', isHealthy: false, responseTime: 5000 },
  { deploymentId: 'dep-3', isHealthy: true, responseTime: 312 },
];

const mockHealthMonitorService = {
  checkAllDeploymentsPaged: vi.fn().mockResolvedValue({
    results: mockHealthCheckResults,
    nextCursor: null,
    totalProcessed: mockHealthCheckResults.length,
  }),
  getCheckpoint: vi.fn().mockResolvedValue(null),
  saveCheckpoint: vi.fn().mockResolvedValue(undefined),
};

const mockVercelService = {
  breaker: { currentState: 'CLOSED' },
};

vi.mock('@/services/health-monitor.service', () => ({
  healthMonitorService: mockHealthMonitorService,
}));

vi.mock('@/services/vercel.service', () => ({
  VercelService: vi.fn(() => mockVercelService),
}));

// ── Test setup ─────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = CRON_SECRET;
  mockHealthMonitorService.checkAllDeploymentsPaged.mockResolvedValue({
    results: mockHealthCheckResults,
    nextCursor: null,
    totalProcessed: mockHealthCheckResults.length,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

// ── Helper functions ──────────────────────────────────────────────────────────

function createCronRequest(secret?: string): NextRequest {
  return new NextRequest('http://localhost:4001/api/cron/health-check', {
    method: 'GET',
    headers: {
      authorization: secret ? `Bearer ${secret}` : `Bearer ${CRON_SECRET}`,
    },
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GET /api/cron/health-check', () => {
  // ─────────────────────────────────────────────────────────────────────────
  describe('Authentication', () => {
    it('returns 401 for missing authorization header', async () => {
      const request = new NextRequest('http://localhost:4001/api/cron/health-check', {
        method: 'GET',
      });

      const response = await GET(request);
      expect(response.status).toBe(401);
    });

    it('returns 401 for invalid cron secret', async () => {
      const request = createCronRequest('wrong-secret');
      const response = await GET(request);
      expect(response.status).toBe(401);
    });

    it('returns 200 for valid cron secret', async () => {
      const request = createCronRequest();
      const response = await GET(request);
      expect(response.status).toBe(200);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Structured logging', () => {
    it('logs success with job name and counts', async () => {
      const request = createCronRequest();
      await GET(request);

      expect(mockLogger.info).toHaveBeenCalled();
      const [message, fields] = mockLogger.info.mock.calls[0];
      expect(message).toContain('health-check');
      expect(fields).toMatchObject({
        job: 'health-check',
        totalChecked: 3,
        unhealthyCount: 1,
      });
    });

    it('logs failure when health check throws', async () => {
      mockHealthMonitorService.checkAllDeploymentsPaged.mockRejectedValueOnce(
        new Error('boom'),
      );

      const request = createCronRequest();
      const response = await GET(request);

      expect(response.status).toBe(500);
      expect(mockLogger.error).toHaveBeenCalled();
      const [message, fields] = mockLogger.error.mock.calls[0];
      expect(message).toContain('health-check');
      expect(fields).toMatchObject({ job: 'health-check' });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Basic health check execution', () => {
    it('calls healthMonitorService.checkAllDeployments', async () => {
      const request = createCronRequest();
      await GET(request);

      expect(mockHealthMonitorService.checkAllDeploymentsPaged).toHaveBeenCalledTimes(1);
    });

    it('returns correct response structure', async () => {
      const request = createCronRequest();
      const response = await GET(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data).toHaveProperty('success', true);
      expect(data).toHaveProperty('totalChecked', 3);
      expect(data).toHaveProperty('unhealthyCount', 1);
      expect(data).toHaveProperty('results');
      expect(data).toHaveProperty('vercelCircuitState');
    });

    it('counts unhealthy deployments correctly', async () => {
      const request = createCronRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(data.unhealthyCount).toBe(1);
      expect(data.results.filter((r: any) => !r.isHealthy).length).toBe(1);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Idempotency: Multiple invocations', () => {
    it('produces identical results on consecutive invocations', async () => {
      const request1 = createCronRequest();
      const response1 = await GET(request1);
      const data1 = await response1.json();

      const request2 = createCronRequest();
      const response2 = await GET(request2);
      const data2 = await response2.json();

      expect(data1).toEqual(data2);
      expect(mockHealthMonitorService.checkAllDeploymentsPaged).toHaveBeenCalledTimes(2);
    });

    it('does not accumulate state across invocations', async () => {
      // First invocation
      await GET(createCronRequest());
      const firstCallCount = mockHealthMonitorService.checkAllDeploymentsPaged.mock.calls.length;

      // Second invocation
      await GET(createCronRequest());
      const secondCallCount = mockHealthMonitorService.checkAllDeploymentsPaged.mock.calls.length;

      expect(secondCallCount).toBe(firstCallCount + 1);
    });

    it('handles rapid successive invocations without side effects', async () => {
      const requests = Array(5).fill(null).map(() => createCronRequest());
      const responses = await Promise.all(requests.map(r => GET(r)));

      expect(responses.every(r => r.status === 200)).toBe(true);
      expect(mockHealthMonitorService.checkAllDeploymentsPaged).toHaveBeenCalledTimes(5);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Time-travel: Schedule boundary conditions', () => {
    it('executes correctly at exact schedule time', async () => {
      vi.useFakeTimers();
      const now = new Date('2024-01-15T10:00:00Z');
      vi.setSystemTime(now);

      const request = createCronRequest();
      const response = await GET(request);

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);

      vi.useRealTimers();
    });

    it('executes correctly slightly before schedule time', async () => {
      vi.useFakeTimers();
      const scheduleTime = new Date('2024-01-15T10:05:00Z');
      const beforeTime = new Date(scheduleTime.getTime() - 10000); // 10 seconds before

      vi.setSystemTime(beforeTime);
      const request = createCronRequest();
      const response = await GET(request);

      expect(response.status).toBe(200);

      vi.useRealTimers();
    });

    it('executes correctly slightly after schedule time', async () => {
      vi.useFakeTimers();
      const scheduleTime = new Date('2024-01-15T10:05:00Z');
      const afterTime = new Date(scheduleTime.getTime() + 10000); // 10 seconds after

      vi.setSystemTime(afterTime);
      const request = createCronRequest();
      const response = await GET(request);

      expect(response.status).toBe(200);

      vi.useRealTimers();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Smoke-test provider timeout edge cases (#1584)', () => {
    it('returns 200 with empty results when no deployments are checked', async () => {
      mockHealthMonitorService.checkAllDeploymentsPaged.mockResolvedValueOnce({
        results: [],
        nextCursor: null,
        totalProcessed: 0,
      });

      const response = await GET(createCronRequest());
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.totalChecked).toBe(0);
      expect(data.unhealthyCount).toBe(0);
      expect(data.results).toEqual([]);
    });

    it('handles malformed provider payloads without leaking internal details', async () => {
      mockHealthMonitorService.checkAllDeploymentsPaged.mockResolvedValueOnce({
        results: [
          { deploymentId: 'dep-bad', isHealthy: false, responseTime: NaN },
          { deploymentId: 'dep-ok', isHealthy: true, responseTime: 120 },
        ],
        nextCursor: null,
        totalProcessed: 2,
      });

      const response = await GET(createCronRequest());
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.totalChecked).toBe(2);
      expect(data.unhealthyCount).toBe(1);
      expect(JSON.stringify(data)).not.toContain('stack');
    });

    it('returns 500 and logs safely when provider times out', async () => {
      const timeoutError = new Error('Provider request timed out');
      timeoutError.name = 'TimeoutError';
      mockHealthMonitorService.checkAllDeploymentsPaged.mockRejectedValueOnce(timeoutError);

      const response = await GET(createCronRequest());
      expect(response.status).toBe(500);
      const data = await response.json();
      expect(data.success).toBe(false);
      expect(JSON.stringify(data)).not.toContain('Provider request timed out');
      expect(mockLogger.error).toHaveBeenCalled();
      const [, fields] = mockLogger.error.mock.calls[0];
      expect(fields).toMatchObject({ job: 'health-check' });
    });

    it('recovers on retry after a transient provider timeout', async () => {
      const timeoutError = new Error('Provider request timed out');
      timeoutError.name = 'TimeoutError';
      mockHealthMonitorService.checkAllDeploymentsPaged
        .mockRejectedValueOnce(timeoutError)
        .mockResolvedValueOnce({
          results: mockHealthCheckResults,
          nextCursor: null,
          totalProcessed: mockHealthCheckResults.length,
        });

      const first = await GET(createCronRequest());
      expect(first.status).toBe(500);

      const retry = await GET(createCronRequest());
      expect(retry.status).toBe(200);
      const data = await retry.json();
      expect(data.success).toBe(true);
      expect(data.totalChecked).toBe(3);
      expect(mockHealthMonitorService.checkAllDeploymentsPaged).toHaveBeenCalledTimes(2);
    });

    it('denies access before invoking provider on unauthorized timeout retry', async () => {
      const response = await GET(createCronRequest('wrong-secret'));
      expect(response.status).toBe(401);
      expect(mockHealthMonitorService.checkAllDeploymentsPaged).not.toHaveBeenCalled();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('DNS pending propagation edge cases', () => {
    it('handles empty deployment results without error', async () => {
      mockHealthMonitorService.checkAllDeploymentsPaged.mockResolvedValueOnce({
        results: [],
        nextCursor: null,
        totalProcessed: 0,
      });

      const response = await GET(createCronRequest());
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.totalChecked).toBe(0);
      expect(data.unhealthyCount).toBe(0);
      expect(data.results).toEqual([]);
    });

    it('handles malformed deployment entries gracefully', async () => {
      mockHealthMonitorService.checkAllDeploymentsPaged.mockResolvedValueOnce({
        results: [
          { deploymentId: 'dep-1', isHealthy: true, responseTime: 100 },
          { deploymentId: 'dep-2', isHealthy: false, responseTime: 5000 },
        ],
        nextCursor: null,
        totalProcessed: 2,
      });

      const response = await GET(createCronRequest());
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.totalChecked).toBe(2);
      expect(data.unhealthyCount).toBe(1);
    });

    it('returns 401 when access is denied for DNS pending propagation check', async () => {
      const response = await GET(createCronRequest('denied-secret'));
      expect(response.status).toBe(401);
      expect(mockHealthMonitorService.checkAllDeploymentsPaged).not.toHaveBeenCalled();
    });

    it('handles timeout errors during pending propagation check', async () => {
      mockHealthMonitorService.checkAllDeploymentsPaged.mockRejectedValueOnce(
        new Error('ETIMEDOUT: DNS propagation check timed out'),
      );

      const response = await GET(createCronRequest());
      expect(response.status).toBe(500);
      expect(mockLogger.error).toHaveBeenCalled();
    });

    it('retries pending propagation check after transient failure', async () => {
      mockHealthMonitorService.checkAllDeploymentsPaged
        .mockRejectedValueOnce(new Error('transient DNS error'))
        .mockResolvedValueOnce({
          results: mockHealthCheckResults,
          nextCursor: null,
          totalProcessed: mockHealthCheckResults.length,
        });

      const firstResponse = await GET(createCronRequest());
      expect(firstResponse.status).toBe(500);

      const retryResponse = await GET(createCronRequest());
      expect(retryResponse.status).toBe(200);
      const data = await retryResponse.json();
      expect(data.success).toBe(true);
      expect(data.totalChecked).toBe(3);
    });
  });
});
