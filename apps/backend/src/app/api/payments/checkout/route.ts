import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { z } from 'zod';
import { withAuth } from '@/lib/api/with-auth';
import { paymentService, CheckoutLockError } from '@/services/payment.service';
import { getValidPriceIds } from '@/lib/stripe/pricing';

const checkoutSchema = z.object({
    priceId: z.string().trim().min(1).max(255),
    successUrl: z.string().url().optional(),
    cancelUrl: z.string().url().optional(),
});

type CheckoutInput = z.infer<typeof checkoutSchema>;

function normalizeUrl(value?: string): string | undefined {
    if (!value) return undefined;
    try {
        const url = new URL(value);
        // Drop fragments and normalize trailing slashes so equivalent URLs
        // produce the same idempotency fingerprint.
        url.hash = '';
        if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
            url.pathname = url.pathname.replace(/\/+$/, '');
        }
        return url.toString();
    } catch {
        return undefined;
    }
}

function normalizeCheckoutInput(input: CheckoutInput): CheckoutInput {
    return {
        priceId: input.priceId.trim(),
        successUrl: normalizeUrl(input.successUrl),
        cancelUrl: normalizeUrl(input.cancelUrl),
    };
}

/**
 * Derives a deterministic idempotency key from the authenticated user and the
 * normalized checkout parameters. Retries with the same payload reuse the same
 * key so the payment service can return the existing session instead of
 * creating a duplicate.
 */
function deriveIdempotencyKey(userId: string, input: CheckoutInput): string {
    const fingerprint = JSON.stringify([
        userId,
        input.priceId,
        input.successUrl ?? null,
        input.cancelUrl ?? null,
    ]);
    return createHash('sha256').update(fingerprint).digest('hex');
}

function isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const err = error as { name?: string; code?: string; message?: string };
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
    if (err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED') return true;
    return typeof err.message === 'string' && /timed?\s*out/i.test(err.message);
}

function isDeniedError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const err = error as { status?: number; statusCode?: number; code?: string };
    const status = err.status ?? err.statusCode;
    return status === 401 || status === 403 || err.code === 'FORBIDDEN';
}

/**
 * POST /api/payments/checkout
 * Creates a Stripe checkout session for the authenticated user.
 * Returns { sessionId, url } on success.
 */
export const POST = withAuth(async (req: NextRequest, { user }) => {
    let rawBody: unknown;
    try {
        rawBody = await req.json();
    } catch {
        return NextResponse.json({ error: 'Malformed JSON body' }, { status: 400 });
    }

    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }

    const parsed = checkoutSchema.safeParse(rawBody);

    if (!parsed.success) {
        return NextResponse.json(
            { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
            { status: 400 }
        );
    }

    const input = normalizeCheckoutInput(parsed.data);

    // Reject price IDs that are not mapped to a known tier.
    // This prevents callers from passing arbitrary Stripe price IDs.
    const validIds = getValidPriceIds();
    if (!validIds.includes(input.priceId)) {
        return NextResponse.json({ error: 'Invalid price ID' }, { status: 400 });
    }

    const idempotencyKey = deriveIdempotencyKey(user.id, input);

    try {
        const session = await paymentService.createCheckoutSession(
            user.id,
            input.priceId,
            input.successUrl,
            input.cancelUrl,
            { idempotencyKey }
        );
        return NextResponse.json(session);
    } catch (error: unknown) {
        if (error instanceof CheckoutLockError) {
            return NextResponse.json(
                { error: 'Checkout already in progress. Please retry shortly.' },
                { status: 409, headers: { 'Retry-After': '10' } }
            );
        }

        if (isDeniedError(error)) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }

        if (isTimeoutError(error)) {
            return NextResponse.json(
                { error: 'Checkout service timed out. Please retry.' },
                { status: 504, headers: { 'Retry-After': '5' } }
            );
        }

        const message = error instanceof Error ? error.message : '';
        const isClientError = message === 'User email not found';
        if (isClientError) {
            return NextResponse.json({ error: message }, { status: 400 });
        }

        // Log only a safe, non-sensitive summary; never log raw provider payloads.
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        console.error('Error creating checkout session', { errorName });

        return NextResponse.json(
            { error: 'Failed to create checkout session' },
            { status: 500 }
        );
    }
});
