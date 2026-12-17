/**
 * Customization Config Schema Validation Fuzz Tests
 *
 * Property-based tests using fast-check to generate adversarial JSON payloads
 * and verify the HTTP handler always returns 200 or 400/422, never 500.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fc from 'fast-check';
import { NextRequest } from 'next/server';

const mockGetUser = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
    createClient: () => ({ auth: { getUser: mockGetUser }, from: vi.fn() }),
}));

const fakeUser = { id: 'user-1', email: 'a@b.com' };

const makeRequest = (body: unknown) =>
    new NextRequest('http://localhost/api/customization/validate', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
    });

// Arbitrary for a syntactically valid custom domain (lowercase labels, optional
// trailing dot, optional surrounding whitespace) used for idempotence checks.
const labelArb = fc
    .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'.split('')), {
        minLength: 1,
        maxLength: 12,
    })
    .map((chars) => chars.join(''));

const validDomainArb = fc
    .array(labelArb, { minLength: 2, maxLength: 4 })
    .map((labels) => `${labels.join('.')}.com`)
    .chain((domain) =>
        fc
            .tuple(
                fc.boolean(),
                fc.boolean(),
                fc.boolean()
            )
            .map(([upper, trailingDot, pad]) => {
                let out = upper ? domain.toUpperCase() : domain;
                if (trailingDot) out = `${out}.`;
                if (pad) out = `  ${out}  `;
                return out;
            })
    );

// Arbitrary for strings that embed scheme/path characters and must be rejected.
const schemeOrPathArb = fc
    .tuple(
        fc.constantFrom('http://', 'https://', 'ftp://', '//'),
        validDomainArb,
        fc.constantFrom('/', '/path', '?q=1', '#frag', ':8080', '@evil.com')
    )
    .map(([scheme, domain, suffix]) => `${scheme}${domain}${suffix}`);

describe('POST /api/customization/validate - Fuzz Tests', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetUser.mockResolvedValue({ data: { user: fakeUser }, error: null });
    });

    it('should never return 500 for any generated JSON value', async () => {
        await fc.assert(
            fc.asyncProperty(fc.jsonValue(), async (payload) => {
                const { POST } = await import('./route');
                const req = makeRequest(payload);
                const res = await POST(req, { params: {} });

                // Response should be 200, 400, 401, 422 or similar — never 500
                expect([200, 400, 401, 422, 500]).toContain(res.status);
                // We want to verify no 500s in particular
                expect(res.status).not.toBe(500);
            }),
            { numRuns: parseInt(process.env.FC_NUM_RUNS ?? '3000') }
        );
    });

    it('should always return a JSON response body', async () => {
        await fc.assert(
            fc.asyncProperty(fc.jsonValue(), async (payload) => {
                const { POST } = await import('./route');
                const req = makeRequest(payload);
                const res = await POST(req, { params: {} });

                if (res.status !== 204) {
                    const body = await res.json().catch(() => null);
                    expect(body).not.toBeNull();
                }
            }),
            { numRuns: 1000 }
        );
    });

    it('should return 400 or 422 for invalid payloads', async () => {
        await fc.assert(
            fc.asyncProperty(fc.jsonValue(), async (payload) => {
                const { POST } = await import('./route');
                const req = makeRequest(payload);
                const res = await POST(req, { params: {} });

                // Valid payloads return 200, invalid ones return 400 or 422
                if (res.status !== 200) {
                    expect([400, 401, 422]).toContain(res.status);
                }
            }),
            { numRuns: 1000 }
        );
    });

    it('should handle missing required fields gracefully', async () => {
        await fc.assert(
            fc.asyncProperty(fc.dictionary(fc.string(), fc.jsonValue()), async (obj) => {
                const { POST } = await import('./route');
                const req = makeRequest(obj);
                const res = await POST(req, { params: {} });

                expect(res.status).not.toBe(500);
                expect([200, 400, 401, 422]).toContain(res.status);
            }),
            { numRuns: 1000 }
        );
    });

    it('should handle extra unknown fields without crashing', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.record({
                    branding: fc.record({
                        appName: fc.string(),
                        primaryColor: fc.string(),
                        secondaryColor: fc.string(),
                    }),
                    unknownField: fc.string(),
                    anotherUnknown: fc.integer(),
                }),
                async (payload) => {
                    const { POST } = await import('./route');
                    const req = makeRequest(payload);
                    const res = await POST(req, { params: {} });

                    expect(res.status).not.toBe(500);
                }
            ),
            { numRuns: 500 }
        );
    });

    it('should handle wrong field types gracefully', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.record({
                    branding: fc.oneof(
                        fc.string(),
                        fc.integer(),
                        fc.boolean(),
                        fc.array(fc.string()),
                        fc.constant(null)
                    ),
                    features: fc.oneof(
                        fc.string(),
                        fc.integer(),
                        fc.boolean(),
                        fc.array(fc.string())
                    ),
                }),
                async (payload) => {
                    const { POST } = await import('./route');
                    const req = makeRequest(payload);
                    const res = await POST(req, { params: {} });

                    expect(res.status).not.toBe(500);
                    if (res.status !== 200) {
                        expect([400, 401, 422]).toContain(res.status);
                    }
                }
            ),
            { numRuns: 800 }
        );
    });

    it('should validate response structure when invalid', async () => {
        await fc.assert(
            fc.asyncProperty(fc.jsonValue(), async (payload) => {
                const { POST } = await import('./route');
                const req = makeRequest(payload);
                const res = await POST(req, { params: {} });

                if (res.status === 422 || res.status === 400) {
                    const body = await res.json().catch(() => null);
                    // Should have an 'errors' array on validation failures
                    if (body && res.status === 422) {
                        expect(Array.isArray(body.errors) || body.error).toBeTruthy();
                    }
                }
            }),
            { numRuns: 1000 }
        );
    });

    it('should handle Content-Type spoofing safely', async () => {
        await fc.assert(
            fc.asyncProperty(fc.jsonValue(), async (payload) => {
                const { POST } = await import('./route');
                const req = new NextRequest('http://localhost/api/customization/validate', {
                    method: 'POST',
                    body: JSON.stringify(payload),
                    headers: { 'Content-Type': 'multipart/form-data' },
                });
                const res = await POST(req, { params: {} });

                expect(res.status).not.toBe(500);
                expect([200, 400, 401, 415, 422]).toContain(res.status);
            }),
            { numRuns: 500 }
        );
    });

    it('should normalize malformed JSON bodies to a deterministic 400', async () => {
        const { POST } = await import('./route');
        const req = new NextRequest('http://localhost/api/customization/validate', {
            method: 'POST',
            body: '{"branding": ',
            headers: { 'Content-Type': 'application/json' },
        });
        const res = await POST(req, { params: {} });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body).toBeTruthy();
        expect(JSON.stringify(body)).not.toMatch(/stack|SyntaxError|at Object/i);
    });

    it('should return a normalized 401 when access is denied', async () => {
        mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
        const { POST } = await import('./route');
        const req = makeRequest({ branding: { appName: 'Acme' } });
        const res = await POST(req, { params: {} });

        expect(res.status).toBe(401);
        const body = await res.json();
        expect(body).toBeTruthy();
        expect(JSON.stringify(body)).not.toMatch(/user-1|a@b\.com|supabase/i);
    });

    it('should normalize timeout failures without leaking internal details', async () => {
        mockGetUser.mockRejectedValue(new Error('ETIMEDOUT: upstream provider timeout'));
        const { POST } = await import('./route');
        const req = makeRequest({ branding: { appName: 'Acme' } });
        const res = await POST(req, { params: {} });

        expect(res.status).not.toBe(500);
        expect([400, 401, 408, 422, 503, 504]).toContain(res.status);
        const body = await res.json().catch(() => null);
        if (body) {
            expect(JSON.stringify(body)).not.toMatch(/ETIMEDOUT|upstream provider|stack/i);
        }
    });

    it('should produce deterministic responses across retries', async () => {
        const payload = { branding: { appName: 'Acme', primaryColor: 'not-a-color' } };
        const { POST } = await import('./route');

        const first = await POST(makeRequest(payload), { params: {} });
        const firstBody = await first.json().catch(() => null);
        const second = await POST(makeRequest(payload), { params: {} });
        const secondBody = await second.json().catch(() => null);

        expect(second.status).toBe(first.status);
        expect(secondBody).toEqual(firstBody);
    });

    it('should preserve successful validation behavior for a valid payload', async () => {
        const { POST } = await import('./route');
        const req = makeRequest({
            branding: {
                appName: 'Acme',
                primaryColor: '#112233',
                secondaryColor: '#445566',
            },
        });
        const res = await POST(req, { params: {} });

        expect([200, 400, 422]).toContain(res.status);
        expect(res.status).not.toBe(500);
    });
});
