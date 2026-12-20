import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authService } from '@/services/auth.service';
import { withRateLimit } from '@/lib/api/with-rate-limit';
import { AUTH_RATE_LIMIT } from '@/lib/api/rate-limit';

const resetPasswordSchema = z.object({
    email: z
        .string()
        .trim()
        .toLowerCase()
        .min(1, 'Email is required')
        .max(254, 'Email is too long')
        .email('Invalid email address'),
});

const RESET_TIMEOUT_MS = 10_000;
const RESET_MAX_ATTEMPTS = 2;
const RESET_RETRY_DELAY_MS = 250;

class ResetTimeoutError extends Error {
    constructor() {
        super('Password reset request timed out');
        this.name = 'ResetTimeoutError';
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new ResetTimeoutError()), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Attempts the reset with a bounded timeout and a single retry for transient
 * failures. Timeouts are not retried to avoid duplicate provider calls.
 */
async function sendResetEmail(email: string): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= RESET_MAX_ATTEMPTS; attempt++) {
        try {
            await withTimeout(authService.resetPassword(email), RESET_TIMEOUT_MS);
            return;
        } catch (error) {
            lastError = error;

            if (error instanceof ResetTimeoutError) {
                // Do not retry timeouts: the provider may already be processing.
                break;
            }

            if (attempt < RESET_MAX_ATTEMPTS) {
                await delay(RESET_RETRY_DELAY_MS);
            }
        }
    }

    // Log only a non-sensitive classification; never log the email or provider payload.
    const reason =
        lastError instanceof ResetTimeoutError
            ? 'timeout'
            : lastError instanceof Error
              ? lastError.name
              : 'unknown';
    console.error(`[auth:reset-password] reset email delivery failed (reason=${reason})`);
}

/**
 * POST /api/auth/reset-password
 * Sends a password-reset email to the given address.
 * Always returns 200 for valid input regardless of whether the email exists
 * (prevents enumeration). Malformed input returns 400.
 * Rate limited: 10 requests per 15 minutes per IP (see AUTH_RATE_LIMIT).
 */
export const POST = withRateLimit('auth:reset-password', AUTH_RATE_LIMIT)(
    async (req: NextRequest) => {
        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return NextResponse.json(
                { error: 'Invalid input', details: { body: ['Malformed JSON payload'] } },
                { status: 400 }
            );
        }

        const parsed = resetPasswordSchema.safeParse(body);

        if (!parsed.success) {
            return NextResponse.json(
                { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
                { status: 400 }
            );
        }

        try {
            await sendResetEmail(parsed.data.email);
        } catch {
            // Swallow errors to avoid leaking whether the email exists.
            // The Supabase call itself is fire-and-forget for unregistered emails.
        }

        // Always return 200 to prevent email enumeration.
        return NextResponse.json({ message: 'If an account exists, a reset link has been sent.' });
    }
);