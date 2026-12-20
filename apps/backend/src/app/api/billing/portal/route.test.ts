import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockCreateBillingPortalSession = vi.fn();
const mockGetUser = vi.fn();
const mockCreateClient = vi.fn();

vi.mock('@/lib/stripe', () => ({
  stripe: {
    billingPortal: {
      sessions: {
        create: (...args: unknown[]) => mockCreateBillingPortalSession(...args),
      },
    },
  },
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => mockCreateClient(),
}));

import { POST } from './route';

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/billing/portal', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/billing/portal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateClient.mockResolvedValue({
      auth: { getUser: () => mockGetUser() },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns a portal url on success', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user_1', email: 'user@example.com' } },
      error: null,
    });
    mockCreateBillingPortalSession.mockResolvedValue({
      url: 'https://billing.stripe.com/session/abc',
    });

    const res = await POST(makeRequest({ returnUrl: 'https://app.example.com/billing' }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.url).toBe('https://billing.stripe.com/session/abc');
    expect(mockCreateBillingPortalSession).toHaveBeenCalledTimes(1);
  });

  it('rejects unauthenticated requests', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });

    const res = await POST(makeRequest({ returnUrl: 'https://app.example.com/billing' }));

    expect(res.status).toBe(401);
    expect(mockCreateBillingPortalSession).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON bodies', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user_1', email: 'user@example.com' } },
      error: null,
    });

    const res = await POST(makeRequest('{not-json'));

    expect(res.status).toBe(400);
    expect(mockCreateBillingPortalSession).not.toHaveBeenCalled();
  });

  it('rejects empty bodies', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user_1', email: 'user@example.com' } },
      error: null,
    });

    const res = await POST(makeRequest(''));

    expect(res.status).toBe(400);
    expect(mockCreateBillingPortalSession).not.toHaveBeenCalled();
  });

  it('handles expired portal sessions by creating a fresh one', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user_1', email: 'user@example.com' } },
      error: null,
    });
    mockCreateBillingPortalSession
      .mockRejectedValueOnce(Object.assign(new Error('session expired'), { code: 'resource_missing' }))
      .mockResolvedValueOnce({ url: 'https://billing.stripe.com/session/fresh' });

    const res = await POST(makeRequest({ returnUrl: 'https://app.example.com/billing' }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.url).toBe('https://billing.stripe.com/session/fresh');
    expect(mockCreateBillingPortalSession).toHaveBeenCalledTimes(2);
  });

  it('returns 504 when Stripe times out', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user_1', email: 'user@example.com' } },
      error: null,
    });
    mockCreateBillingPortalSession.mockRejectedValue(
      Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
    );

    const res = await POST(makeRequest({ returnUrl: 'https://app.example.com/billing' }));

    expect(res.status).toBe(504);
  });

  it('does not leak internal provider payloads in error responses', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user_1', email: 'user@example.com' } },
      error: null,
    });
    mockCreateBillingPortalSession.mockRejectedValue(
      Object.assign(new Error('stripe failure'), {
        code: 'api_error',
        raw: { secret: 'sk_live_should_not_leak' },
      }),
    );

    const res = await POST(makeRequest({ returnUrl: 'https://app.example.com/billing' }));
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(text).not.toContain('sk_live_should_not_leak');
  });
});
