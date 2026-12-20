/**
 * Regression tests for replaying Stripe payment webhook events that are
 * structurally incomplete or no longer applicable.
 *
 * The DLQ replay processor feeds the stored payload straight back into
 * PaymentService.handleWebhook. An event that throws there can never be
 * replayed successfully, so these malformed shapes must be treated as a
 * no-op rather than an exception.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PaymentService } from './payment.service';

const { mockSubscriptionsRetrieve, mockFrom } = vi.hoisted(() => ({
    mockSubscriptionsRetrieve: vi.fn(),
    mockFrom: vi.fn(),
}));

vi.mock('@/lib/stripe/client', () => ({
    stripe: {
        customers: { create: vi.fn() },
        checkout: { sessions: { create: vi.fn() } },
        subscriptions: {
            retrieve: mockSubscriptionsRetrieve,
            update: vi.fn(),
        },
    },
}));

vi.mock('@/lib/stripe/pricing', () => ({
    getTierFromPriceId: (priceId: string) => (priceId === 'price_pro' ? 'pro' : 'free'),
}));

vi.mock('@/lib/supabase/server', () => ({
    createClient: () => ({ from: mockFrom }),
}));

function checkoutEvent(object: Record<string, unknown>) {
    return {
        id: 'evt_replay_1',
        type: 'checkout.session.completed',
        data: { object },
    } as any;
}

describe('PaymentService.handleWebhook replay edge cases', () => {
    let service: PaymentService;

    beforeEach(() => {
        vi.clearAllMocks();
        service = new PaymentService();
    });

    it('skips a checkout session without a metadata object instead of throwing', async () => {
        await expect(
            service.handleWebhook(checkoutEvent({ id: 'cs_1', subscription: 'sub_1' }))
        ).resolves.toBeUndefined();

        expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
        expect(mockFrom).not.toHaveBeenCalled();
    });

    it('skips a checkout.session.completed for a one-off payment (no subscription)', async () => {
        await expect(
            service.handleWebhook(
                checkoutEvent({ id: 'cs_2', subscription: null, metadata: { user_id: 'user_1' } })
            )
        ).resolves.toBeUndefined();

        expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
        expect(mockFrom).not.toHaveBeenCalled();
    });

    it('skips tier lookup when the subscription has no priced items, without throwing', async () => {
        mockSubscriptionsRetrieve.mockResolvedValue({ id: 'sub_1', items: { data: [] } });

        await expect(
            service.handleWebhook(
                checkoutEvent({ id: 'cs_3', subscription: 'sub_1', metadata: { user_id: 'user_1' } })
            )
        ).resolves.toBeUndefined();

        expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_1');
        expect(mockFrom).not.toHaveBeenCalled();
    });

    it('still activates the subscription when a replayed checkout is valid', async () => {
        mockSubscriptionsRetrieve.mockResolvedValue({
            id: 'sub_1',
            items: { data: [{ price: { id: 'price_pro' } }] },
        });
        const eq = vi.fn().mockResolvedValue({ error: null });
        const update = vi.fn().mockReturnValue({ eq });
        mockFrom.mockReturnValue({ update });

        await service.handleWebhook(
            checkoutEvent({ id: 'cs_4', subscription: 'sub_1', metadata: { user_id: 'user_1' } })
        );

        expect(mockFrom).toHaveBeenCalledWith('profiles');
        expect(update).toHaveBeenCalledWith({
            subscription_tier: 'pro',
            subscription_status: 'active',
            stripe_subscription_id: 'sub_1',
        });
        expect(eq).toHaveBeenCalledWith('id', 'user_1');
    });
});
