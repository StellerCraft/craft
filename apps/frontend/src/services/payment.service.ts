import { stripe } from '@/lib/stripe/client';
import { getTierFromPriceId } from '@/lib/stripe/pricing';
import { createClient } from '@/lib/supabase/server';
import type {
    CheckoutSession,
    SubscriptionStatus,
    StripeEvent,
} from '@craft/types';

const PORTAL_SESSION_TIMEOUT_MS = 10_000;
const PORTAL_SESSION_MAX_ATTEMPTS = 3;
const PORTAL_SESSION_RETRY_BASE_DELAY_MS = 200;

export class PaymentService {
    /**
     * Create a Stripe checkout session for subscription
     */
    async createCheckoutSession(
        userId: string,
        priceId: string,
        successUrl?: string,
        cancelUrl?: string
    ): Promise<CheckoutSession> {
        const supabase = createClient();

        // Get or create Stripe customer
        const { data: profile } = await supabase
            .from('profiles')
            .select('stripe_customer_id')
            .eq('id', userId)
            .single();

        let customerId = profile?.stripe_customer_id;

        if (!customerId) {
            // Get user email
            const {
                data: { user },
            } = await supabase.auth.getUser();

            if (!user?.email) {
                throw new Error('User email not found');
            }

            // Create Stripe customer
            const customer = await stripe.customers.create({
                email: user.email,
                metadata: {
                    supabase_user_id: userId,
                },
            });

            customerId = customer.id;

            // Update profile with customer ID
            await supabase
                .from('profiles')
                .update({ stripe_customer_id: customerId })
                .eq('id', userId);
        }

        // Create checkout session
        const session = await stripe.checkout.sessions.create({
            customer: customerId,
            mode: 'subscription',
            payment_method_types: ['card'],
            line_items: [
                {
                    price: priceId,
                    quantity: 1,
                },
            ],
            success_url: successUrl ?? `${process.env.NEXT_PUBLIC_APP_URL}/dashboard?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: cancelUrl ?? `${process.env.NEXT_PUBLIC_APP_URL}/pricing`,
            metadata: {
                user_id: userId,
            },
        });

        return {
            sessionId: session.id,
            url: session.url!,
        };
    }

    /**
     * Get subscription status for a user
     */
    async getSubscriptionStatus(userId: string): Promise<SubscriptionStatus> {
        const supabase = createClient();

        const { data: profile } = await supabase
            .from('profiles')
            .select(
                'subscription_tier, subscription_status, stripe_subscription_id'
            )
            .eq('id', userId)
            .single();

        if (!profile?.stripe_subscription_id) {
            return {
                tier: 'free',
                status: 'active',
                currentPeriodEnd: new Date(),
                cancelAtPeriodEnd: false,
            };
        }

        // Get subscription from Stripe
        const subscription = await stripe.subscriptions.retrieve(
            profile.stripe_subscription_id
        );

        return {
            tier: profile.subscription_tier,
            status: subscription.status as any,
            currentPeriodEnd: new Date((subscription as any).current_period_end * 1000),
            cancelAtPeriodEnd: (subscription as any).cancel_at_period_end,
        };
    }

    /**
     * Create a Stripe billing portal session for a user.
     *
     * Validates inputs, resolves the Stripe customer, and retries transient
     * failures with a bounded timeout. Errors are sanitized so provider
     * payloads and secrets are never surfaced to callers or logs.
     */
    async createCustomerPortalSession(
        userId: string,
        returnUrl?: string
    ): Promise<{ url: string }> {
        const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
        if (!normalizedUserId) {
            throw new Error('Invalid user identifier');
        }

        const normalizedReturnUrl = this.normalizeReturnUrl(returnUrl);

        const supabase = createClient();

        const { data: profile, error: profileError } = await supabase
            .from('profiles')
            .select('stripe_customer_id')
            .eq('id', normalizedUserId)
            .single();

        if (profileError) {
            throw new Error('Unable to load billing profile');
        }

        const customerId = profile?.stripe_customer_id;
        if (!customerId || typeof customerId !== 'string') {
            throw new Error('No billing account found for user');
        }

        const session = await this.withPortalRetry(() =>
            this.withTimeout(
                stripe.billingPortal.sessions.create({
                    customer: customerId,
                    return_url: normalizedReturnUrl,
                }),
                PORTAL_SESSION_TIMEOUT_MS
            )
        );

        if (!session || typeof session.url !== 'string' || !session.url) {
            throw new Error('Unable to create billing portal session');
        }

        return { url: session.url };
    }

    /**
     * Validate and normalize the portal return URL. Falls back to the
     * configured app URL when no override is supplied.
     */
    private normalizeReturnUrl(returnUrl?: string): string {
        const fallback = `${process.env.NEXT_PUBLIC_APP_URL}/dashboard`;

        if (returnUrl === undefined || returnUrl === null) {
            return fallback;
        }

        if (typeof returnUrl !== 'string') {
            throw new Error('Invalid return URL');
        }

        const trimmed = returnUrl.trim();
        if (!trimmed) {
            return fallback;
        }

        let parsed: URL;
        try {
            parsed = new URL(trimmed);
        } catch {
            throw new Error('Invalid return URL');
        }

        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new Error('Invalid return URL');
        }

        const appUrl = process.env.NEXT_PUBLIC_APP_URL;
        if (appUrl) {
            try {
                const allowed = new URL(appUrl);
                if (parsed.origin !== allowed.origin) {
                    throw new Error('Invalid return URL');
                }
            } catch (err) {
                if (err instanceof Error && err.message === 'Invalid return URL') {
                    throw err;
                }
                throw new Error('Invalid return URL');
            }
        }

        return parsed.toString();
    }

    /**
     * Reject a promise if it does not settle within the given timeout.
     */
    private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error('Billing provider request timed out'));
            }, timeoutMs);

            promise.then(
                (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                (error) => {
                    clearTimeout(timer);
                    reject(error);
                }
            );
        });
    }

    /**
     * Retry transient provider failures with exponential backoff.
     */
    private async withPortalRetry<T>(operation: () => Promise<T>): Promise<T> {
        let lastError: unknown;

        for (let attempt = 1; attempt <= PORTAL_SESSION_MAX_ATTEMPTS; attempt++) {
            try {
                return await operation();
            } catch (error) {
                lastError = error;

                if (!this.isRetryablePortalError(error) || attempt === PORTAL_SESSION_MAX_ATTEMPTS) {
                    break;
                }

                const delay = PORTAL_SESSION_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }

        throw this.sanitizePortalError(lastError);
    }

    private isRetryablePortalError(error: unknown): boolean {
        if (!error || typeof error !== 'object') {
            return false;
        }

        const candidate = error as { statusCode?: number; code?: string; type?: string; message?: string };

        if (candidate.code === 'ETIMEDOUT' || candidate.code === 'ECONNRESET') {
            return true;
        }

        if (typeof candidate.statusCode === 'number') {
            return candidate.statusCode === 429 || candidate.statusCode >= 500;
        }

        if (typeof candidate.message === 'string' && /timed out/i.test(candidate.message)) {
            return true;
        }

        return false;
    }

    private sanitizePortalError(error: unknown): Error {
        if (error instanceof Error && /timed out/i.test(error.message)) {
            return new Error('Billing provider request timed out');
        }

        const candidate = (error ?? {}) as { statusCode?: number };

        if (typeof candidate.statusCode === 'number' && candidate.statusCode >= 500) {
            return new Error('Billing provider is temporarily unavailable');
        }

        if (candidate.statusCode === 429) {
            return new Error('Too many billing requests, please try again later');
        }

        return new Error('Unable to create billing portal session');
    }

    /**
     * Cancel a subscription
     */
    async cancelSubscription(subscriptionId: string): Promise<void> {
        await stripe.subscriptions.update(subscriptionId, {
            cancel_at_period_end: true,
        });
    }

    /**
     * Handle Stripe webhook events
     */
    async handleWebhook(event: StripeEvent): Promise<void> {
        const supabase = createClient();

        switch (event.type) {
            case 'checkout.session.completed': {
                const session = event.data.object as any;
                const userId = session.metadata.user_id;

                if (!userId) {
                    console.error('No user_id in session metadata');
                    return;
                }

                // Get subscription
                const subscription = await stripe.subscriptions.retrieve(
                    session.subscription as string
                );

                // Determine tier from price
                const tier = this.getTierFromPrice(
                    subscription.items.data[0].price.id
                );

                // Update profile
                await supabase
                    .from('profiles')
                    .update({
                        subscription_tier: tier,
                        subscription_status: 'active',
                        stripe_subscription_id: subscription.id,
                    })
                    .eq('id', userId);

                break;
            }

            case 'customer.subscription.updated': {
                const subscription = event.data.object as any;

                // Find user by customer ID
                const { data: profile } = await supabase
                    .from('profiles')
                    .select('id')
                    .eq('stripe_customer_id', subscription.customer)
                    .single();

                if (!profile) {
                    console.error('Profile not found for customer:', subscription.customer);
                    return;
                }

                // Update subscription status
                await supabase
                    .from('profiles')
                    .update({
                        subscription_status: subscription.status,
                    })
                    .eq('id', profile.id);

                break;
            }

            case 'customer.subscription.deleted': {
                const subscription = event.data.object as any;

                // Find user by customer ID
                const { data: profile } = await supabase
                    .from('profiles')
                    .select('id')
                    .eq('stripe_customer_id', subscription.customer)
                    .single();

                if (!profile) {
                    console.error('Profile not found for customer:', subscription.customer);
                    return;
                }

                // Downgrade to free tier
                await supabase
                    .from('profiles')
                    .update({
                        subscription_tier: 'free',
                        subscription_status: 'canceled',
                        stripe_subscription_id: null,
                    })
                    .eq('id', profile.id);

                break;
            }

            case 'invoice.payment_failed': {
                const invoice = event.data.object as any;

                // Find user by customer ID
                const { data: profile } = await supabase
                    .from('profiles')
                    .select('id')
                    .eq('stripe_customer_id', invoice.customer)
                    .single();

                if (!profile) {
                    console.error('Profile not found for customer:', invoice.customer);
                    return;
                }

                // Mark subscription as past due
                await supabase
                    .from('profiles')
                    .update({
                        subscription_status: 'past_due',
                    })
                    .eq('id', profile.id);

                break;
            }
        }
    }

    /**
     * Determine subscription tier from Stripe price ID.
     * Delegates to the canonical pricing config.
     */
    private getTierFromPrice(priceId: string): 'free' | 'pro' | 'enterprise' {
        return getTierFromPriceId(priceId);
    }
}

// Export singleton instance
export const paymentService = new PaymentService();
