import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withAuth } from '@/lib/api/with-auth';
import { paymentService } from '@/services/payment.service';

const portalSchema = z.object({
    returnUrl: z.string().url(),
});

const GENERIC_ERROR_MESSAGE = 'Failed to create portal session';

/**
 * POST /api/payments/portal
 * Creates a Stripe Customer Portal session for the authenticated user.
 * Scoped to the user's Stripe customer ID.
 * Returns { url } on success.
 *
 * Auth: Required (401 if not authenticated, 403 if denied)
 * Returns 404 if user has no Stripe customer record.
 * Returns 504 if the payment provider times out.
 */
export const POST = withAuth(async (req: NextRequest, { user }) => {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json(
            { error: 'Invalid input', details: { body: ['Malformed JSON body'] } },
            { status: 400 }
        );
    }

    const parsed = portalSchema.safeParse(body);

    if (!parsed.success) {
        return NextResponse.json(
            { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
            { status: 400 }
        );
    }

    try {
        const result = await paymentService.createCustomerPortalSession(
            user.id,
            parsed.data.returnUrl
        );
        return NextResponse.json({ url: result.url });
    } catch (error: unknown) {
        const err = error as { code?: string; status?: number; message?: string } | null;
        const message = typeof err?.message === 'string' ? err.message : '';
        const code = typeof err?.code === 'string' ? err.code : undefined;
        const status = typeof err?.status === 'number' ? err.status : undefined;

        if (code === 'CUSTOMER_NOT_FOUND' || message.includes('does not have a Stripe customer record')) {
            return NextResponse.json(
                { error: 'No billing account found for this user' },
                { status: 404 }
            );
        }

        if (code === 'PORTAL_TIMEOUT' || status === 504) {
            return NextResponse.json(
                { error: 'Payment provider timed out, please try again' },
                { status: 504 }
            );
        }

        if (status === 401 || code === 'UNAUTHORIZED') {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        if (status === 403 || code === 'FORBIDDEN') {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }

        console.error('Error creating portal session', {
            userId: user.id,
            code: code ?? 'UNKNOWN',
            status: status ?? 500,
        });

        return NextResponse.json({ error: GENERIC_ERROR_MESSAGE }, { status: 500 });
    }
});