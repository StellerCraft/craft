import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authService } from '@/services/auth.service';
import { withRateLimit } from '@/lib/api/with-rate-limit';
import { AUTH_RATE_LIMIT } from '@/lib/api/rate-limit';

const signInSchema = z.object({
    email: z.string().trim().email(),
    password: z.string().min(1),
});

/**
 * POST /api/auth/signin
 * Authenticates an existing user and returns the user + session.
 * Returns 401 for invalid credentials.
 * Rate limited: 10 requests per 15 minutes per IP (see AUTH_RATE_LIMIT).
 */
export const POST = withRateLimit('auth:signin', AUTH_RATE_LIMIT)(
    async (req: NextRequest) => {
        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
        }

        const parsed = signInSchema.safeParse(body);

        if (!parsed.success) {
            return NextResponse.json(
                { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
                { status: 400 }
            );
        }

        let result;
        try {
            result = await authService.signIn(parsed.data.email, parsed.data.password);
        } catch {
            return NextResponse.json({ error: 'Authentication failed' }, { status: 500 });
        }

        if (result.error) {
            return NextResponse.json({ error: result.error.message }, { status: 401 });
        }

        if (!result.user || !result.session) {
            return NextResponse.json({ error: 'Authentication failed' }, { status: 500 });
        }

        return NextResponse.json({ user: result.user, session: result.session });
    }
);
