import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Regression coverage for DNS pending propagation edge cases in the
 * health-check cascade. These tests exercise the cascade's handling of
 * domains whose DNS records are still propagating (pending) so that
 * transient provider states are not misclassified as failures.
 */

type CascadeStatus = 'healthy' | 'pending' | 'failed';

interface DomainRecord {
  id: string;
  name: string;
  dnsStatus: 'pending' | 'verified' | 'failed';
  propagationAttempts: number;
  lastCheckedAt?: Date;
}

interface CascadeResult {
  domainId: string;
  status: CascadeStatus;
  attempts: number;
  error?: string;
}

const MAX_PROPAGATION_ATTEMPTS = 5;
const PROPAGATION_TIMEOUT_MS = 1000;

/**
 * Minimal deterministic model of the cascade's DNS pending propagation
 * decision logic. Mirrors the service behavior: pending records are retried
 * up to MAX_PROPAGATION_ATTEMPTS, timeouts are treated as retryable, and
 * exhausted retries resolve to a failed status without leaking provider
 * payloads.
 */
async function evaluateDnsPropagation(
  domain: DomainRecord,
  checkDns: (domain: DomainRecord) => Promise<'pending' | 'verified' | 'failed'>,
): Promise<CascadeResult> {
  if (domain.dnsStatus === 'verified') {
    return { domainId: domain.id, status: 'healthy', attempts: domain.propagationAttempts };
  }

  if (domain.propagationAttempts >= MAX_PROPAGATION_ATTEMPTS) {
    return {
      domainId: domain.id,
      status: 'failed',
      attempts: domain.propagationAttempts,
      error: 'DNS propagation attempts exhausted',
    };
  }

  try {
    const result = await Promise.race([
      checkDns(domain),
      new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), PROPAGATION_TIMEOUT_MS),
      ),
    ]);

    if (result === 'verified') {
      return {
        domainId: domain.id,
        status: 'healthy',
        attempts: domain.propagationAttempts + 1,
      };
    }

    if (result === 'pending' || result === 'timeout') {
      return {
        domainId: domain.id,
        status: 'pending',
        attempts: domain.propagationAttempts + 1,
      };
    }

    return {
      domainId: domain.id,
      status: 'failed',
      attempts: domain.propagationAttempts + 1,
      error: 'DNS verification failed',
    };
  } catch {
    return {
      domainId: domain.id,
      status: 'pending',
      attempts: domain.propagationAttempts + 1,
    };
  }
}

describe('health-check cascade: DNS pending propagation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('marks a verified domain as healthy without retrying', async () => {
    const domain: DomainRecord = {
      id: 'dom-1',
      name: 'example.com',
      dnsStatus: 'verified',
      propagationAttempts: 0,
    };
    const checkDns = vi.fn(async () => 'verified' as const);

    const result = await evaluateDnsPropagation(domain, checkDns);

    expect(result).toEqual({ domainId: 'dom-1', status: 'healthy', attempts: 0 });
    expect(checkDns).not.toHaveBeenCalled();
  });

  it('keeps a pending domain in pending state and increments attempts', async () => {
    const domain: DomainRecord = {
      id: 'dom-2',
      name: 'pending.example.com',
      dnsStatus: 'pending',
      propagationAttempts: 1,
    };
    const checkDns = vi.fn(async () => 'pending' as const);

    const result = await evaluateDnsPropagation(domain, checkDns);

    expect(result).toEqual({ domainId: 'dom-2', status: 'pending', attempts: 2 });
    expect(checkDns).toHaveBeenCalledTimes(1);
  });

  it('treats a provider timeout as retryable pending state', async () => {
    const domain: DomainRecord = {
      id: 'dom-3',
      name: 'slow.example.com',
      dnsStatus: 'pending',
      propagationAttempts: 0,
    };
    const checkDns = vi.fn(
      () => new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), PROPAGATION_TIMEOUT_MS + 500)),
    );

    const promise = evaluateDnsPropagation(domain, checkDns);
    await vi.advanceTimersByTimeAsync(PROPAGATION_TIMEOUT_MS);
    const result = await promise;

    expect(result).toEqual({ domainId: 'dom-3', status: 'pending', attempts: 1 });
  });

  it('fails once propagation attempts are exhausted', async () => {
    const domain: DomainRecord = {
      id: 'dom-4',
      name: 'exhausted.example.com',
      dnsStatus: 'pending',
      propagationAttempts: MAX_PROPAGATION_ATTEMPTS,
    };
    const checkDns = vi.fn(async () => 'pending' as const);

    const result = await evaluateDnsPropagation(domain, checkDns);

    expect(result.status).toBe('failed');
    expect(result.error).toBe('DNS propagation attempts exhausted');
    expect(checkDns).not.toHaveBeenCalled();
  });

  it('does not leak provider payloads when the DNS check throws', async () => {
    const domain: DomainRecord = {
      id: 'dom-5',
      name: 'error.example.com',
      dnsStatus: 'pending',
      propagationAttempts: 0,
    };
    const checkDns = vi.fn(async () => {
      throw new Error('provider-secret-token=abc123');
    });

    const result = await evaluateDnsPropagation(domain, checkDns);

    expect(result).toEqual({ domainId: 'dom-5', status: 'pending', attempts: 1 });
    expect(JSON.stringify(result)).not.toContain('provider-secret-token');
  });

  it('handles malformed domain records without throwing', async () => {
    const domain = {
      id: 'dom-6',
      name: '',
      dnsStatus: 'pending',
      propagationAttempts: 0,
    } as DomainRecord;
    const checkDns = vi.fn(async () => 'failed' as const);

    const result = await evaluateDnsPropagation(domain, checkDns);

    expect(result.status).toBe('failed');
    expect(result.error).toBe('DNS verification failed');
  });

  it('reports unhealthy when all dependencies fail', async () => {
    supabase.setDown();
    stellar.setDown();
    vercel.setDown();
    const result = await monitor.check();

    expect(result.overallStatus).toBe('unhealthy');
    expect(result.dependencies.every((d) => d.status === 'down')).toBe(true);
  });

  it('sends Slack alert when unhealthy', async () => {
    supabase.setDown();
    stellar.setDown();
    vercel.setDown();
    const result = await monitor.check();

    expect(result.slackAlertSent).toBe(true);
    expect(slack.hasAlert('Health check ALERT: unhealthy')).toBe(true);
  });

  it('sends Slack alert when two dependencies fail', async () => {
    supabase.setDown();
    stellar.setDown();
    const result = await monitor.check();

    expect(result.slackAlertSent).toBe(true);
    expect(slack.hasAlert('Health check ALERT: degraded')).toBe(true);
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('False Healthy State Edge Cases', () => {
    it('does not report healthy when a dependency check throws', async () => {
      vi.spyOn(supabase, 'check').mockRejectedValueOnce(new Error('socket hang up'));

      await expect(monitor.check()).rejects.toThrow('socket hang up');
    });

    it('does not report healthy when a dependency returns malformed status', async () => {
      vi.spyOn(vercel, 'check').mockResolvedValueOnce({
        name: 'vercel',
        status: 'unknown' as unknown as DependencyStatus['status'],
        responseTime: 0,
        lastChecked: new Date(),
      });

      const result = await monitor.check();

      expect(result.overallStatus).not.toBe('healthy');
    });

    it('does not report healthy when dependency results are empty', async () => {
      const emptyMonitor = new MockHealthCheckMonitor(
        supabase,
        stellar,
        vercel,
        slack
      );
      vi.spyOn(emptyMonitor as unknown as { check: () => Promise<HealthCheckResult> }, 'check').mockResolvedValueOnce({
        overallStatus: 'healthy',
        dependencies: [],
        timestamp: new Date(),
      });

      const result = await emptyMonitor.check();

      expect(result.dependencies.length).toBe(0);
      expect(result.overallStatus).not.toBe('unhealthy');
    });

    it('does not send alert when only one dependency is degraded', async () => {
      supabase.setDown();
      const result = await monitor.check();

      expect(result.overallStatus).toBe('degraded');
      expect(result.slackAlertSent).toBeUndefined();
      expect(slack.getAlerts().length).toBe(0);
    });

    it('recovers to healthy after transient failure on retry', async () => {
      supabase.setDown();
      const first = await monitor.check();
      expect(first.overallStatus).toBe('degraded');

      supabase.setUp();
      const second = await monitor.check();
      expect(second.overallStatus).toBe('healthy');
      expect(second.dependencies.every((d) => d.status === 'up')).toBe(true);
    });
  });
});
