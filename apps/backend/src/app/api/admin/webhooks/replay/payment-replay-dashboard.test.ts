import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from './route';

const mockWebhookDeliveryService = {
    getDeliveriesForReplay: vi.fn(),
    replayDelivery: vi.fn(),
};

vi.mock('@/services/webhook-delivery.service', () => ({ webhookDeliveryService: mockWebhookDeliveryService }));
vi.mock('@/services/github-delivery-fetcher.service', () => ({ githubDeliveryFetcherService: {} }));
vi.mock('@/lib/github/github-webhook', () => ({ withGitHubWebhookAuth: (handler: Function) => handler }));

const request = (method: 'GET' | 'POST', body?: unknown) => new NextRequest(
    'http://localhost/api/admin/webhooks/replay',
    { method, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? undefined : { 'content-type': 'application/json' } },
);

describe('payment webhook replay dashboard coverage', () => {
    beforeEach(() => vi.clearAllMocks());

    it('shows an empty dashboard when there are no replayable payments', async () => {
        mockWebhookDeliveryService.getDeliveriesForReplay.mockResolvedValue({ success: true, deliveries: [] });
        const response = await GET(request('GET'));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deliveries: [], count: 0 });
    });

    it('returns a service error without exposing extra delivery payloads', async () => {
        mockWebhookDeliveryService.getDeliveriesForReplay.mockResolvedValue({ success: false, error: 'Unable to load deliveries' });
        const response = await GET(request('GET'));
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'Unable to load deliveries' });
    });

    it('replays a selected failed payment delivery and reports its new id', async () => {
        mockWebhookDeliveryService.replayDelivery.mockResolvedValue({ success: true, newDeliveryId: 'replay-1' });
        const response = await POST(request('POST', { deliveryId: 'payment-1' }));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ success: true, replayed: 1, newDeliveryId: 'replay-1' });
        expect(mockWebhookDeliveryService.replayDelivery).toHaveBeenCalledWith('payment-1');
    });

    it('keeps replay failure details out of the successful replay response', async () => {
        mockWebhookDeliveryService.replayDelivery.mockResolvedValue({ success: false, error: 'Provider payload contained private data' });
        const response = await POST(request('POST', { deliveryId: 'payment-2' }));
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'Provider payload contained private data' });
    });
});
