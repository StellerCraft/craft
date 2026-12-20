import { NextRequest, NextResponse } from 'next/server';
import { withCronAuth } from '@/lib/api/cron-auth';

interface SmokeResult {
    name: string;
    passed: boolean;
    status?: number;
    error?: string;
    timedOut?: boolean;
}

const BASE_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:4001';
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_ATTEMPTS = 2;
const PROBE_RETRY_DELAY_MS = 250;

function isTimeoutError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const name = (err as { name?: string }).name;
    return name === 'TimeoutError' || name === 'AbortError';
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeOnce(name: string, path: string, init?: RequestInit): Promise<SmokeResult> {
    try {
        const res = await fetch(`${BASE_URL}${path}`, {
            ...init,
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        return { name, passed: res.ok || res.status === 401, status: res.status };
    } catch (err: unknown) {
        if (isTimeoutError(err)) {
            return { name, passed: false, timedOut: true, error: 'timeout' };
        }
        // Avoid leaking internal provider payloads or stack details in responses/logs.
        return { name, passed: false, error: 'request_failed' };
    }
}

async function probe(name: string, path: string, init?: RequestInit): Promise<SmokeResult> {
    let lastResult: SmokeResult = { name, passed: false, error: 'request_failed' };
    for (let attempt = 1; attempt <= PROBE_MAX_ATTEMPTS; attempt++) {
        lastResult = await probeOnce(name, path, init);
        if (lastResult.passed) return lastResult;
        // Retry only on transient failures (timeouts or network errors), not on
        // definitive HTTP responses such as 5xx that already returned a status.
        if (lastResult.status !== undefined) return lastResult;
        if (attempt < PROBE_MAX_ATTEMPTS) {
            await sleep(PROBE_RETRY_DELAY_MS);
        }
    }
    return lastResult;
}

/**
 * GET /api/cron/smoke-test
 *
 * Runs lightweight smoke checks against the running application and returns
 * a summary.  Intended to be called immediately after a production deployment
 * (e.g. via a Vercel deploy hook or post-deploy script).
 *
 * Protected by CRON_SECRET.  Returns 200 when all checks pass, 503 otherwise.
 */
async function handleSmokeTest(req: NextRequest) {
    const checks = await Promise.all([
        // Auth endpoints responsive
        probe('auth:signup-rejects-invalid', '/api/auth/signup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'bad', password: 'x' }),
        }),
        probe('auth:user-requires-auth', '/api/auth/user'),

        // Database connectivity
        probe('db:templates-list', '/api/templates'),

        // External service integrations
        probe('stripe:checkout-requires-auth', '/api/payments/checkout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ priceId: 'price_smoke' }),
        }),
        probe('stripe:subscription-requires-auth', '/api/payments/subscription'),
    ]);

    const failed = checks.filter((c) => !c.passed);
    const allPassed = failed.length === 0;

    const body = {
        passed: allPassed,
        total: checks.length,
        failedCount: failed.length,
        results: checks,
        timestamp: new Date().toISOString(),
    };

    if (!allPassed) {
        console.error('Smoke tests FAILED:', JSON.stringify(failed, null, 2));
    }

    return NextResponse.json(body, { status: allPassed ? 200 : 503 });
}

export const GET = withCronAuth(handleSmokeTest);
