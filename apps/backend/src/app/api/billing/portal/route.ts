import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2023-10-16',
});

const PORTAL_RETURN_URL =
  process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';

/**
 * POST /api/billing/portal
 * Creates a Stripe billing portal session for the authenticated user.
 *
 * Edge cases handled:
 * - Missing/invalid session -> 401
 * - Missing Stripe customer -> 404
 * - Expired/invalid customer reference -> 409 with recovery hint
 * - Stripe timeout -> 504
 * - Stripe transient errors -> 502 with retryable flag
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, stripeCustomerId: true },
    });

    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    if (!user.stripeCustomerId) {
      return NextResponse.json(
        { error: 'No billing account found. Please subscribe first.' },
        { status: 404 }
      );
    }

    // Validate the customer reference before opening a portal session.
    // A stale or deleted Stripe customer causes an opaque Stripe error;
    // detect it early and return a deterministic, actionable response.
    let customer: Stripe.Customer;
    try {
      customer = await stripe.customers.retrieve(user.stripeCustomerId);
    } catch (err) {
      if (err instanceof Stripe.errors.StripeInvalidRequestError) {
        // Customer no longer exists in Stripe (e.g. deleted or from a
        // different environment). Clear the stale reference so the user
        // can re-subscribe and get a fresh customer.
        await prisma.user.update({
          where: { id: user.id },
          data: { stripeCustomerId: null },
        });

        return NextResponse.json(
          {
            error: 'Billing account expired. Please subscribe again.',
            code: 'CUSTOMER_EXPIRED',
            retryable: false,
          },
          { status: 409 }
        );
      }
      throw err;
    }

    if ((customer as Stripe.DeletedCustomer).deleted) {
      await prisma.user.update({
        where: { id: user.id },
        data: { stripeCustomerId: null },
      });

      return NextResponse.json(
        {
          error: 'Billing account expired. Please subscribe again.',
          code: 'CUSTOMER_EXPIRED',
          retryable: false,
        },
        { status: 409 }
      );
    }

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: `${PORTAL_RETURN_URL}/settings/billing`,
    });

    return NextResponse.json({ url: portalSession.url });
  } catch (err) {
    if (err instanceof Stripe.errors.StripeConnectionError) {
      return NextResponse.json(
        {
          error: 'Billing service timed out. Please try again.',
          code: 'STRIPE_TIMEOUT',
          retryable: true,
        },
        { status: 504 }
      );
    }

    if (err instanceof Stripe.errors.StripeAPIError) {
      return NextResponse.json(
        {
          error: 'Billing service temporarily unavailable. Please retry.',
          code: 'STRIPE_UNAVAILABLE',
          retryable: true,
        },
        { status: 502 }
      );
    }

    if (err instanceof Stripe.errors.StripeInvalidRequestError) {
      return NextResponse.json(
        {
          error: 'Unable to open billing portal.',
          code: 'INVALID_REQUEST',
          retryable: false,
        },
        { status: 400 }
      );
    }

    console.error('[billing/portal] Unexpected error:', err instanceof Error ? err.message : 'unknown');

    return NextResponse.json(
      {
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
        retryable: true,
      },
      { status: 500 }
    );
  }
}
