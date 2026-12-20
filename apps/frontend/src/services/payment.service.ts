import { stripe } from '@/lib/stripe/client';
import { getTierFromPriceId } from '@/lib/stripe/pricing';
import { createClient } from '@/lib/supabase/server';
import type {
    CheckoutSession,
    SubscriptionStatus,
    StripeEvent,
} from '@craft/types';

export type PaymentErrorCode =
    | 'INVALID_INPUT'
    | 'UNAUTHORIZED'
    | 'TIMEOUT'
    | 'NETWORK'
    | 'PROVIDER_ERROR';

export class PaymentServiceError extends Error {
    readonly code: PaymentErrorCode;
    readonly retryable: boolean;

    constructor(code: PaymentErrorCode, message: string, retryable = false) {
        super(message);
        this.name = 'PaymentServiceError';
        this.code = code;
        this.retryable = retryable;
    }
}

const DEFAULT_TIMEOUT_MS = 15_000;

const PORTAL_SESSION_TIMEOUT_MS = 10_000;
const PORTAL_SESSION_MAX_ATTEMPTS = 3;
const PORTAL_SESSION_RETRY_BASE_DELAY_MS = 200;

export class PaymentService {
    private readonly inFlightCheckouts = new Map<string, Promise<CheckoutSession>>();

    /**
     * Create a Stripe checkout session for subscription.
     *
     * Deterministic idempotency: the same user + price + URLs always map to the
     * same idempotency key, and concurrent calls for the same key share a single
     * in-flight request so double clicks / retries cannot create duplicates.
     */
    async createCheckoutSession(
        userId: string,
        priceId: string,
        successUrl?: string,
        cancelUrl?: string
    ): Promise<CheckoutSession> {
        const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
        const normalizedPriceId = typeof priceId === 'string' ? priceId.trim() : '';

        if (!normalizedUserId) {
            throw new PaymentServiceError('INVALID_INPUT', 'A valid user id is required');
        }
        if (!normalizedPriceId) {
            throw new PaymentServiceError('INVALID_INPUT', 'A valid price id is required');
        }

        const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/+$/, '');
        const normalizedSuccessUrl = this.normalizeUrl(
            successUrl,
            `${appUrl}/dashboard?session_id={CHECKOUT_SESSION_ID}`
        );
        const normalizedCancelUrl = this.normalizeUrl(cancelUrl, `${appUrl}/pricing`);

        if (!normalizedSuccessUrl || !normalizedCancelUrl) {
            throw new PaymentServiceError('INVALID_INPUT', 'Checkout redirect URLs are invalid');
        }

        const idempotencyKey = this.buildIdempotencyKey(
            normalizedUserId,
            normalizedPriceId,
            normalizedSuccessUrl,
            normalizedCancelUrl
        );

        const existing = this.inFlightCheckouts.get(idempotencyKey);
        if (existing) {
            return existing;
        }

        const promise = this.createCheckoutSessionInternal(
            normalizedUserId,
            normalizedPriceId,
            normalizedSuccessUrl,
            normalizedCancelUrl,
            idempotencyKey
        ).finally(() => {
            this.inFlightCheckouts.delete(idempotencyKey);
        });

        this.inFlightCheckouts.set(idempotencyKey, promise);
        return promise;
    }

    private async createCheckoutSessionInternal(
        userId: string,
        priceId: string,
        successUrl: string,
        cancelUrl: string,
        idempotencyKey: string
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
                throw new PaymentServiceError('UNAUTHORIZED', 'User email not found');
            }

            // Create Stripe customer
            const customer = await this.withTimeout(
                stripe.customers.create(
                    {
                        email: user.email,
                        metadata: {
                            supabase_user_id: userId,
                        },
                    },
                    { idempotencyKey: `${idempotencyKey}:customer` }
                )
            );

            customerId = customer.id;

            // Update profile with customer ID
            await supabase
                .from('profiles')
                .update({ stripe_customer_id: customerId })
                .eq('id', userId);
        }

        // Create checkout session
        const session = await this.withTimeout(
            stripe.checkout.sessions.create(
                {
                    customer: customerId,
                    mode: 'subscription',
                    payment_method_types: ['card'],
                    line_items: [
                        {
                            price: priceId,
                            quantity: 1,
                        },
                    ],
                    success_url: successUrl,
                    cancel_url: cancelUrl,
                    metadata: {
                        user_id: userId,
                    },
                },
                { idempotencyKey }
            )
        );

        if (!session?.id || !session.url) {
            throw new PaymentServiceError(
                'PROVIDER_ERROR',
                'Checkout session could not be created'
            );
        }

        return {
            sessionId: session.id,
            url: session.url,
        };
    }

    private normalizeUrl(candidate: string | undefined, fallback: string): string {
        const raw = (candidate ?? '').trim() || fallback.trim();
        if (!raw) {
            return '';
        }
        try {
            const parsed = new URL(raw);
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                return '';
            }
            return parsed.toString();
        } catch {
            return '';
        }
    }

    private buildIdempotencyKey(
        userId: string,
        priceId: string,
        successUrl: string,
        cancelUrl: string
    ): string {
        // Deterministic, non-reversible key derived from the request shape.
        const payload = `${userId}|${priceId}|${successUrl}|${cancelUrl}`;
        let hash = 2166136261;
        for (let i = 0; i < payload.length; i += 1) {
            hash ^= payload.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return `checkout_${(hash >>> 0).toString(16)}`;
    }

    private async withTimeout<T>(operation: Promise<T>): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new PaymentServiceError('TIMEOUT', 'Payment provider timed out', true));
            }, DEFAULT_TIMEOUT_MS);
        });

        try {
            return await Promise.race([operation, timeout]);
        } catch (error) {
            if (error instanceof PaymentServiceError) {
                throw error;
            }
            const code = (error as { code?: string })?.code;
            if (code === 'ETIMEDOUT' || code === 'ECONNABORTED') {
                throw new PaymentServiceError('TIMEOUT', 'Payment provider timed out', true);
            }
            if (
                code === 'ECONNRESET' ||
                code === 'ENOTFOUND' ||
                code === 'EAI_AGAIN' ||
                code === 'ECONNREFUSED'
            ) {
                throw new PaymentServiceError('NETWORK', 'Payment provider is unreachable', true);
            }
            throw new PaymentServiceError('PROVIDER_ERROR', 'Payment provider request failed');
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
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
            throw new PaymentServiceError('INVALID_INPUT', 'A valid user id is required');
        }

        const normalizedReturnUrl = this.normalizePortalReturnUrl(returnUrl);

        const supabase = createClient();

        const { data: profile, error: profileError } = await supabase
            .from('profiles')
            .select('stripe_customer_id')
            .eq('id', normalizedUserId)
            .single();

        if (profileError) {
            throw new PaymentServiceError('PROVIDER_ERROR', 'Unable to load billing profile');
        }

        const customerId = profile?.stripe_customer_id;
        if (!customerId || typeof customerId !== 'string') {
            throw new PaymentServiceError('INVALID_INPUT', 'No billing account found for user');
        }

        const session = await this.withPortalRetry(() =>
            this.withPortalTimeout(
                stripe.billingPortal.sessions.create({
                    customer: customerId,
                    return_url: normalizedReturnUrl,
                }),
                PORTAL_SESSION_TIMEOUT_MS
            )
        );

        if (!session || typeof session.url !== 'string' || !session.url) {
            throw new PaymentServiceError(
                'PROVIDER_ERROR',
                'Unable to create billing portal session'
            );
        }

        return { url: session.url };
    }

    /**
     * Validate and normalize the portal return URL. Falls back to the
     * configured app URL when no override is supplied.
     */
    private normalizePortalReturnUrl(returnUrl?: string): string {
        const fallback = `${process.env.NEXT_PUBLIC_APP_URL}/dashboard`;

        if (returnUrl === undefined || returnUrl === null) {
            return fallback;
        }

        if (typeof returnUrl !== 'string') {
            throw new PaymentServiceError('INVALID_INPUT', 'Invalid return URL');
        }

        const trimmed = returnUrl.trim();
        if (!trimmed) {
            return fallback;
        }

        let parsed: URL;
        try {
            parsed = new URL(trimmed);
        } catch {
            throw new PaymentServiceError('INVALID_INPUT', 'Invalid return URL');
        }

        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new PaymentServiceError('INVALID_INPUT', 'Invalid return URL');
        }

        const appUrl = process.env.NEXT_PUBLIC_APP_URL;
        if (appUrl) {
            let allowed: URL;
            try {
                allowed = new URL(appUrl);
            } catch {
                throw new PaymentServiceError('INVALID_INPUT', 'Invalid return URL');
            }
            if (parsed.origin !== allowed.origin) {
                throw new PaymentServiceError('INVALID_INPUT', 'Invalid return URL');
            }
        }

        return parsed.toString();
    }

    /**
     * Reject a promise if it does not settle within the given timeout.
     */
    private withPortalTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new PaymentServiceError('TIMEOUT', 'Billing provider request timed out', true));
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

        const candidate = error as {
            statusCode?: number;
            code?: string;
            type?: string;
            message?: string;
        };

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

    private sanitizePortalError(error: unknown): PaymentServiceError {
        if (error instanceof PaymentServiceError) {
            return error;
        }

        if (error instanceof Error && /timed out/i.test(error.message)) {
            return new PaymentServiceError('TIMEOUT', 'Billing provider request timed out', true);
        }

        const candidate = (error ?? {}) as { statusCode?: number };

        if (typeof candidate.statusCode === 'number' && candidate.statusCode >= 500) {
            return new PaymentServiceError(
                'PROVIDER_ERROR',
                'Billing provider is temporarily unavailable',
                true
            );
        }

        if (candidate.statusCode === 429) {
            return new PaymentServiceError(
                'PROVIDER_ERROR',
                'Too many billing requests, please try again later',
                true
            );
        }

        return new PaymentServiceError('PROVIDER_ERROR', 'Unable to create billing portal session');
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
                    console.error('Checkout session metadata missing user reference');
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
                    console.error('Profile not found for subscription update');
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
                    console.error('Profile not found for subscription deletion');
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
                    console.error('Profile not found for failed invoice');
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
