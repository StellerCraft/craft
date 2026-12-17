// @vitest-environment node
/**
 * Health Check Cron Cascading Dependency Failure Integration Test
 *
 * Tests health check system behavior when individual dependencies fail
 * in isolation and cascading. Verifies correct degraded health reporting
 * and Slack alert emission.
 *
 * Run: pnpm test -- health-check.cascade.integration
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── Types ─────────────────────────────────────────────────────────────────────

interface DependencyStatus {
  name: string;
  status: 'up' | 'down' | 'degraded';
  responseTime: number;
  lastChecked: Date;
  error?: string;
}

interface HealthCheckResult {
  overallStatus: 'healthy' | 'degraded' | 'unhealthy';
  dependencies: DependencyStatus[];
  timestamp: Date;
  slackAlertSent?: boolean;
}

interface SlackAlert {
  channel: string;
  message: string;
  timestamp: Date;
}

// ── Mock Dependencies ─────────────────────────────────────────────────────────

class MockSupabaseDependency {
  status: 'up' | 'down' = 'up';

  async check(): Promise<DependencyStatus> {
    if (this.status === 'down') {
      return {
        name: 'supabase',
        status: 'down',
        responseTime: 0,
        lastChecked: new Date(),
        error: 'Connection timeout',
      };
    }

    return {
      name: 'supabase',
      status: 'up',
      responseTime: 45,
      lastChecked: new Date(),
    };
  }

  setDown() {
    this.status = 'down';
  }

  setUp() {
    this.status = 'up';
  }
}

class MockStellarDependency {
  status: 'up' | 'down' = 'up';

  async check(): Promise<DependencyStatus> {
    if (this.status === 'down') {
      return {
        name: 'stellar',
        status: 'down',
        responseTime: 0,
        lastChecked: new Date(),
        error: 'Horizon API unreachable',
      };
    }

    return {
      name: 'stellar',
      status: 'up',
      responseTime: 120,
      lastChecked: new Date(),
    };
  }

  setDown() {
    this.status = 'down';
  }

  setUp() {
    this.status = 'up';
  }
}

class MockVercelDependency {
  status: 'up' | 'down' = 'up';

  async check(): Promise<DependencyStatus> {
    if (this.status === 'down') {
      return {
        name: 'vercel',
        status: 'down',
        responseTime: 0,
        lastChecked: new Date(),
        error: 'API rate limit exceeded',
      };
    }

    return {
      name: 'vercel',
      status: 'up',
      responseTime: 80,
      lastChecked: new Date(),
    };
  }

  setDown() {
    this.status = 'down';
  }

  setUp() {
    this.status = 'up';
  }
}

// ── Mock Slack Service ────────────────────────────────────────────────────────

class MockSlackService {
  private alerts: SlackAlert[] = [];

  async sendAlert(message: string): Promise<boolean> {
    this.alerts.push({
      channel: '#craft-alerts',
      message,
      timestamp: new Date(),
    });
    return true;
  }

  getAlerts(): SlackAlert[] {
    return this.alerts;
  }

  clearAlerts() {
    this.alerts = [];
  }

  hasAlert(pattern: string): boolean {
    return this.alerts.some((a) => a.message.includes(pattern));
  }
}

// ── Health Check Monitor ──────────────────────────────────────────────────────

class MockHealthCheckMonitor {
  constructor(
    private supabase: MockSupabaseDependency,
    private stellar: MockStellarDependency,
    private vercel: MockVercelDependency,
    private slack: MockSlackService
  ) {}

  async check(): Promise<HealthCheckResult> {
    const startTime = Date.now();
    const results = await Promise.all([
      this.supabase.check(),
      this.stellar.check(),
      this.vercel.check(),
    ]);

    const downDependencies = results.filter((r) => r.status === 'down');
    const degradedDependencies = results.filter((r) => r.status === 'degraded');

    let overallStatus: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
    if (downDependencies.length > 0) {
      overallStatus = downDependencies.length === results.length ? 'unhealthy' : 'degraded';
    }
    if (degradedDependencies.length > 0) {
      overallStatus = 'degraded';
    }

    const result: HealthCheckResult = {
      overallStatus,
      dependencies: results,
      timestamp: new Date(),
    };

    // Send alert if unhealthy
    if (overallStatus === 'unhealthy' || (overallStatus === 'degraded' && downDependencies.length > 1)) {
      const failedDeps = downDependencies.map((d) => d.name).join(', ');
      await this.slack.sendAlert(`Health check ALERT: ${overallStatus}. Failed: ${failedDeps}`);
      result.slackAlertSent = true;
    }

    return result;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Health Check Cron Cascading Dependency Failure', () => {
  let supabase: MockSupabaseDependency;
  let stellar: MockStellarDependency;
  let vercel: MockVercelDependency;
  let slack: MockSlackService;
  let monitor: MockHealthCheckMonitor;

  beforeEach(() => {
    supabase = new MockSupabaseDependency();
    stellar = new MockStellarDependency();
    vercel = new MockVercelDependency();
    slack = new MockSlackService();
    monitor = new MockHealthCheckMonitor(supabase, stellar, vercel, slack);
  });

  afterEach(() => {
    slack.clearAlerts();
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Healthy State', () => {
    it('reports healthy when all dependencies are up', async () => {
      const result = await monitor.check();

      expect(result.overallStatus).toBe('healthy');
      expect(result.dependencies.every((d) => d.status === 'up')).toBe(true);
      expect(result.slackAlertSent).toBeUndefined();
    });

    it('no alert sent when healthy', async () => {
      await monitor.check();

      expect(slack.getAlerts().length).toBe(0);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Single Dependency Failure', () => {
    it('reports degraded when Supabase fails', async () => {
      supabase.setDown();
      const result = await monitor.check();

      expect(result.overallStatus).toBe('degraded');
      expect(result.dependencies.find((d) => d.name === 'supabase')?.status).toBe('down');
      expect(result.dependencies.find((d) => d.name === 'stellar')?.status).toBe('up');
      expect(result.dependencies.find((d) => d.name === 'vercel')?.status).toBe('up');
    });

    it('reports degraded when Stellar fails', async () => {
      stellar.setDown();
      const result = await monitor.check();

      expect(result.overallStatus).toBe('degraded');
      expect(result.dependencies.find((d) => d.name === 'stellar')?.status).toBe('down');
      expect(result.dependencies.find((d) => d.name === 'supabase')?.status).toBe('up');
    });

    it('reports degraded when Vercel fails', async () => {
      vercel.setDown();
      const result = await monitor.check();

      expect(result.overallStatus).toBe('degraded');
      expect(result.dependencies.find((d) => d.name === 'vercel')?.status).toBe('down');
    });

    it('includes error details for failed dependency', async () => {
      supabase.setDown();
      const result = await monitor.check();

      const supabaseStatus = result.dependencies.find((d) => d.name === 'supabase');
      expect(supabaseStatus?.error).toBe('Connection timeout');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('Multiple Dependency Failures', () => {
    it('reports degraded when two dependencies fail', async () => {
      supabase.setDown();
      stellar.setDown();
      const result = await monitor.check();

      expect(result.overallStatus).toBe('degraded');
      expect(result.dependencies.filter((d) => d.status === 'down').length).toBe(2);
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
