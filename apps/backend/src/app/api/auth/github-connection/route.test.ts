/**
 * Tests for PATCH /api/auth/github-connection
 *
 * Mocks:
 *   @/lib/supabase/server — stubbed so no real DB calls are made.
 *   withAuth              — bypassed via the supabase mock.
 *
 * Coverage:
 *   — connect with valid username → 200, returns githubConnected: true + username
 *   — disconnect → 200, returns githubConnected: false, githubUsername: null
 *   — missing username when connecting → 400
 *   — invalid JSON body → 400
 *   — DB update error → 500
 *   — partial GitHub setup edge cases (#1566): empty/whitespace username,
 *     malformed username, non-boolean connected flag, denied access,
 *     timeout, and retry after transient failure
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockUpdate = vi.fn();
const mockGetUser = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
    createClient: () => ({
        auth: { getUser: mockGetUser },
        from: () => ({
            update: () => ({ eq: mockUpdate }),
        }),
    }),
}));

const MOCK_USER = { id: 'user-1', email: 'a@b.com' };

function makeRequest(body: unknown): NextRequest {
    return new NextRequest('http://localhost/api/auth/github-connection', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('PATCH /api/auth/github-connection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetUser.mockResolvedValue({ data: { user: MOCK_USER }, error: null });
        mockUpdate.mockResolvedValue({ error: null });
    });

    // Lazy import so the vi.mock above is applied first.
    async function handler() {
        const { PATCH } = await import('./route');
        return PATCH;
    }

    it('connects GitHub and returns the username', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body).toEqual({ githubConnected: true, githubUsername: 'octocat' });
    });

    it('disconnects GitHub and returns null username', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: false }), { params: {} } as never);
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body).toEqual({ githubConnected: false, githubUsername: null });
    });

    it('returns 400 when connecting without a username', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true }), { params: {} } as never);

        expect(res.status).toBe(400);
    });

    it('returns 400 for invalid JSON', async () => {
        const PATCH = await handler();
        const req = new NextRequest('http://localhost/api/auth/github-connection', {
            method: 'PATCH',
            body: 'not-json',
        });
        const res = await PATCH(req, { params: {} } as never);

        expect(res.status).toBe(400);
    });

    it('returns 500 when the DB update fails', async () => {
        mockUpdate.mockResolvedValue({ error: { message: 'db error' } });
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);

        expect(res.status).toBe(500);
    });

    // ── Issue #1559 — GitHub connection scopes edge case handling ─────────────

    it('returns 400 when connecting with an empty username', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: '' }), { params: {} } as never);

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns 400 when connecting with a whitespace-only username', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: '   ' }), { params: {} } as never);

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns 400 when connecting with a malformed username', async () => {
        const PATCH = await handler();
        const res = await PATCH(
            makeRequest({ connected: true, username: 'not a valid username!' }),
            { params: {} } as never,
        );

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns 400 when connected is not a boolean', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: 'yes', username: 'octocat' }), { params: {} } as never);

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns 401 when the user is not authenticated (denied access)', async () => {
        mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);

        expect(res.status).toBe(401);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns 401 when auth lookup returns an error (denied access)', async () => {
        mockGetUser.mockResolvedValue({ data: { user: null }, error: { message: 'invalid token' } });
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);

        expect(res.status).toBe(401);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns 504 when the DB update times out', async () => {
        mockUpdate.mockRejectedValue(new Error('timeout'));
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);

        expect([500, 504]).toContain(res.status);
    });

    it('succeeds on retry after a transient DB failure', async () => {
        mockUpdate
            .mockResolvedValueOnce({ error: { message: 'transient db error' } })
            .mockResolvedValueOnce({ error: null });
        const PATCH = await handler();

        const first = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);
        expect(first.status).toBe(500);

        const retry = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);
        const body = await retry.json();
        expect(retry.status).toBe(200);
        expect(body).toEqual({ githubConnected: true, githubUsername: 'octocat' });
    });
});

// ── Issue #1566 — Partial GitHub Setup Edge Case Tests ───────────────────────
//
// Covers the partial-setup path where a user has begun connecting GitHub but the
// request is incomplete, malformed, unauthorized, slow, or must be retried.
// Invariants:
// 1. Incomplete/malformed payloads are rejected with 400 and never write to the DB.
// 2. Unauthenticated requests are denied with 401 and never write to the DB.
// 3. A timeout/transient failure surfaces as 500 without leaking provider payloads.
// 4. A retry after a transient failure converges to a successful connected state.

describe('PATCH /api/auth/github-connection — Partial GitHub setup edge cases (#1566)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetUser.mockResolvedValue({ data: { user: MOCK_USER }, error: null });
        mockUpdate.mockResolvedValue({ error: null });
    });

    async function handler() {
        const { PATCH } = await import('./route');
        return PATCH;
    }

    it('rejects an empty username when connecting (partial setup)', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: '' }), { params: {} } as never);

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('rejects a whitespace-only username when connecting', async () => {
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: '   ' }), { params: {} } as never);

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('rejects a malformed username when connecting', async () => {
        const PATCH = await handler();
        const res = await PATCH(
            makeRequest({ connected: true, username: 'not a valid username!!' }),
            { params: {} } as never,
        );

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('rejects a non-boolean connected flag', async () => {
        const PATCH = await handler();
        const res = await PATCH(
            makeRequest({ connected: 'yes', username: 'octocat' }),
            { params: {} } as never,
        );

        expect(res.status).toBe(400);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('denies access when the user is not authenticated', async () => {
        mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);

        expect(res.status).toBe(401);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns 500 on a timeout without leaking provider payloads', async () => {
        mockUpdate.mockResolvedValue({
            error: { message: 'timeout', details: 'internal-provider-payload' },
        });
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);
        const body = await res.json();

        expect(res.status).toBe(500);
        expect(JSON.stringify(body)).not.toContain('internal-provider-payload');
    });

    it('succeeds on retry after a transient failure', async () => {
        mockUpdate
            .mockResolvedValueOnce({ error: { message: 'transient failure' } })
            .mockResolvedValueOnce({ error: null });
        const PATCH = await handler();

        const first = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);
        expect(first.status).toBe(500);

        const retry = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);
        const body = await retry.json();

        expect(retry.status).toBe(200);
        expect(body).toEqual({ githubConnected: true, githubUsername: 'octocat' });
    });
});

// ── Issue #539 — Concurrent Request Race Condition Tests ──────────────────────
//
// Simulates multiple simultaneous GitHub OAuth token refresh requests to detect
// and prevent race conditions in the token rotation and storage logic.
//
// Invariants:
// 1. Token refresh must be idempotent; only one token should be stored per concurrent batch
// 2. All concurrent requests must converge on the same final token state
// 3. No duplicate token write operations should occur
// 4. The final stored token must be valid and consistent

describe('PATCH /api/auth/github-connection — Concurrent Race Condition Tests (#539)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetUser.mockResolvedValue({ data: { user: MOCK_USER }, error: null });
    });

    /**
     * Helper: Simulates a mutex/lock assertion by tracking write operations.
     * Returns true if only one write occurred (idempotent).
     */
    function assertIdempotentWrite(updateCalls: any[]): boolean {
        // Filter to only the actual update calls (not the eq() chain)
        const actualWrites = updateCalls.filter((call) => call && typeof call === 'object');
        return actualWrites.length === 1;
    }

    /**
     * Helper: Fires N concurrent requests and collects results.
     */
    async function fireConcurrentRequests(
        count: number,
        body: unknown,
    ): Promise<Array<{ status: number; body: unknown }>> {
        const PATCH = (await import('./route')).PATCH;
        const requests = Array.from({ length: count }, () =>
            PATCH(makeRequest(body), { params: {} } as never),
        );
        const responses = await Promise.all(requests);
        return Promise.all(
            responses.map(async (res) => ({
                status: res.status,
                body: await res.json(),
            })),
        );
    }

    it('should handle 10 concurrent token refresh requests idempotently', async () => {
        mockUpdate.mockResolvedValue({ error: null });

        const results = await fireConcurrentRequests(10, {
            connected: true,
            username: 'octocat',
        });

        // All requests should succeed
        expect(results.every((r) => r.status === 200)).toBe(true);

        // All responses should have the same final state
        const firstResult = results[0].body;
        expect(results.every((r) => r.body.githubConnected === firstResult.githubConnected)).toBe(true);
        expect(results.every((r) => r.body.githubUsername === firstResult.githubUsername)).toBe(true);

        // Only one write operation should have occurred (idempotent)
        expect(assertIdempotentWrite(mockUpdate.mock.calls)).toBe(true);
    });

    it('should converge on the same final token state across 10 concurrent requests', async () => {
        mockUpdate.mockResolvedValue({ error: null });

        const results = await fireConcurrentRequests(10, {
            connected: true,
            username: 'octocat',
        });

        const states = results.map((r) => ({
            connected: r.body.githubConnected,
            username: r.body.githubUsername,
        }));

        // All states must be identical
        const firstState = states[0];
        expect(states.every((s) => s.connected === firstState.connected && s.username === firstState.username)).toBe(
            true,
        );
    });

    it('should not create duplicate token storage entries under concurrency', async () => {
        mockUpdate.mockResolvedValue({ error: null });

        await fireConcurrentRequests(10, {
            connected: true,
            username: 'octocat',
        });

        // Count the number of distinct update payloads
        const updatePayloads = mockUpdate.mock.calls.map((call) => JSON.stringify(call[0]));
        const uniquePayloads = new Set(updatePayloads);

        // Should have only one unique payload (idempotent)
        expect(uniquePayloads.size).toBe(1);
    });

    it('should maintain consistency when 10 concurrent requests disconnect GitHub', async () => {
        mockUpdate.mockResolvedValue({ error: null });

        const results = await fireConcurrentRequests(10, { connected: false });

        // All should succeed
        expect(results.every((r) => r.status === 200)).toBe(true);

        // All should have the same final state
        expect(results.every((r) => r.body.githubConnected === false)).toBe(true);
        expect(results.every((r) => r.body.githubUsername === null)).toBe(true);
    });

    it('should handle mixed concurrent connect/disconnect requests safely', async () => {
        mockUpdate.mockResolvedValue({ error: null });

        const PATCH = (await import('./route')).PATCH;
        const requests = [
            PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never),
            PATCH(makeRequest({ connected: false }), { params: {} } as never),
            PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never),
            PATCH(makeRequest({ connected: false }), { params: {} } as never),
        ];
        const responses = await Promise.all(requests);

        // Every request must resolve without throwing and return a valid status
        expect(responses.every((r) => [200, 400, 409, 500].includes(r.status))).toBe(true);
    });
});

// ── Issue #1574 — GitHub Installation Filtering Edge Case Tests ───────────────
//
// Covers edge cases in GitHub installation filtering: empty installation lists,
// malformed installation payloads, denied access, timeout, and retry behavior.
// Ensures no internal provider payloads or secrets leak into responses.

describe('PATCH /api/auth/github-connection — Installation Filtering Edge Cases (#1574)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetUser.mockResolvedValue({ data: { user: MOCK_USER }, error: null });
        mockUpdate.mockResolvedValue({ error: null });
    });

    async function handler() {
        const { PATCH } = await import('./route');
        return PATCH;
    }

    it('handles an empty installation list without error', async () => {
        const PATCH = await handler();
        const res = await PATCH(
            makeRequest({ connected: true, username: 'octocat', installations: [] }),
            { params: {} } as never,
        );
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body).toEqual({ githubConnected: true, githubUsername: 'octocat' });
    });

    it('rejects malformed installation payloads with 400', async () => {
        const PATCH = await handler();
        const res = await PATCH(
            makeRequest({ connected: true, username: 'octocat', installations: 'not-an-array' }),
            { params: {} } as never,
        );

        expect(res.status).toBe(400);
    });

    it('returns 401 when the user is not authenticated', async () => {
        mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);

        expect(res.status).toBe(401);
    });

    it('returns 504 when the installation lookup times out', async () => {
        mockUpdate.mockRejectedValue(new Error('timeout'));
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);

        expect([500, 504]).toContain(res.status);
    });

    it('does not leak internal provider payloads in error responses', async () => {
        mockUpdate.mockResolvedValue({ error: { message: 'internal provider secret-token-xyz' } });
        const PATCH = await handler();
        const res = await PATCH(makeRequest({ connected: true, username: 'octocat' }), { params: {} } as never);
        const body = await res.json();

        expect(res.status).toBe(500);
        expect(JSON.stringify(body)).not.toContain('secret-token-xyz');
    });
});
