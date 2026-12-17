import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockReconcileDeployments = vi.fn();
const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

vi.mock('@/lib/deployments/reconcile', () => ({
  reconcileDeployments: (...args: unknown[]) => mockReconcileDeployments(...args),
}));

vi.mock('@/lib/logger', () => ({
  logger: mockLogger,
}));

import { GET } from './route';

describe('cron health-check route - deployment terminal-state reconciliation', () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'test-cron-secret';
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  function makeRequest(headers: Record<string, string> = {}) {
    return new Request('http://localhost/api/cron/health-check', {
      method: 'GET',
      headers,
    });
  }

  it('reconciles terminal-state deployments on success', async () => {
    mockReconcileDeployments.mockResolvedValue({ reconciled: 2, skipped: 0 });

    const res = await GET(
      makeRequest({ authorization: 'Bearer test-cron-secret' }),
    );

    expect(res.status).toBe(200);
    expect(mockReconcileDeployments).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true });
  });

  it('handles empty reconciliation result without error', async () => {
    mockReconcileDeployments.mockResolvedValue({ reconciled: 0, skipped: 0 });

    const res = await GET(
      makeRequest({ authorization: 'Bearer test-cron-secret' }),
    );

    expect(res.status).toBe(200);
    expect(mockReconcileDeployments).toHaveBeenCalledTimes(1);
  });

  it('denies access when authorization header is missing', async () => {
    const res = await GET(makeRequest());

    expect(res.status).toBe(401);
    expect(mockReconcileDeployments).not.toHaveBeenCalled();
  });

  it('denies access when authorization header is malformed', async () => {
    const res = await GET(makeRequest({ authorization: 'Bearer wrong-secret' }));

    expect(res.status).toBe(401);
    expect(mockReconcileDeployments).not.toHaveBeenCalled();
  });

  it('returns an error response when reconciliation times out', async () => {
    const timeoutError = new Error('Reconciliation timed out');
    timeoutError.name = 'TimeoutError';
    mockReconcileDeployments.mockRejectedValue(timeoutError);

    const res = await GET(
      makeRequest({ authorization: 'Bearer test-cron-secret' }),
    );

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(mockLogger.error).toHaveBeenCalled();
  });

  it('retries reconciliation on transient failure and succeeds', async () => {
    mockReconcileDeployments
      .mockRejectedValueOnce(new Error('transient failure'))
      .mockResolvedValueOnce({ reconciled: 1, skipped: 0 });

    const res = await GET(
      makeRequest({ authorization: 'Bearer test-cron-secret' }),
    );

    expect(res.status).toBe(200);
    expect(mockReconcileDeployments).toHaveBeenCalledTimes(2);
  });
});
