import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authService } from '@/services/auth.service';
import { withRateLimit } from '@/lib/api/with-rate-limit';
import { AUTH_RATE_LIMIT } from '@/lib/api/rate-limit';

const signInSchema = z.object({
    email: z.string().trim().toLowerCase().email(),
    password: z.string().min(1),
});

/**
 * Default post-authentication destination. Always returned as an absolute,
 * normalized path so clients never have to infer a redirect target from
 * stale session state (which is the root cause of the redirect loop).
 */
const DEFAULT_REDIRECT_TARGET = '/dashboard';

/**
 * Maximum number of redirect hops a client may request in a single
 * sign-in attempt before we short-circuit the loop.
 */
const MAX_REDIRECT_HOPS = 3;

/**
 * Normalizes a client-supplied redirect target into a safe, same-origin
 * path. Rejects protocol-relative URLs, absolute URLs, and traversal
 * segments so the target can never be used for an open redirect.
 */
function normalizeRedirectTarget(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;

    const trimmed = raw.trim();
    if (!trimmed) return null;

    // Only allow same-origin absolute paths.
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;

    // Reject backslashes and control characters that can be abused to
    // construct protocol-relative or header-injecting targets.
    if (/[\\\u0000-\u001f\u007f]/.test(trimmed)) return null;

    // Reject path traversal segments.
    if (trimmed.split('/').some((segment) => segment === '..' || segment === '.')) {
        return null;
    }

    // Strip any query/hash for comparison purposes but keep the full path.
    return trimmed;
}

/**
 * Reads the number of redirect hops the client has already performed.
 * Returns a bounded integer; malformed values are treated as 0.
 */
function parseRedirectHops(raw: unknown): number {
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string' && typeof value !== 'number') return 0;

    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;

    return Math.min(parsed, MAX_REDIRECT_HOPS + 1);
}

/**
 * Maps an auth service error to a deterministic HTTP status code without
 * leaking credentials or internal provider details.
 */
function mapAuthErrorStatus(error: { code?: string; message?: string } | undefined): number {
    const code = error?.code?.toUpperCase();

    switch (code) {
        case 'TIMEOUT':
        case 'ETIMEDOUT':
        case 'UPSTREAM_TIMEOUT':
            return 504;
        case 'RATE_LIMITED':
        case 'TOO_MANY_REQUESTS':
            return 429;
        case 'UNAVAILABLE':
        case 'SERVICE_UNAVAILABLE':
        case 'RETRYABLE':
            return 503;
        case 'FORBIDDEN':
        case 'ACCOUNT_DISABLED':
        case 'ACCOUNT_LOCKED':
            return 403;
        default:
            return 401;
    }
}

/**
 * POST /api/auth/signin
 * Authenticates an existing user and returns the user + session along with
 * a deterministic redirect target.
 *
 * Status codes:
 *  - 200: authenticated, returns { user, session, redirectTo }
 *  - 400: malformed JSON or invalid input
 *  - 401: invalid credentials
 *  - 403: account denied/disabled
 *  - 429: rate limited
 *  - 503: retryable upstream failure
 *  - 504: upstream timeout
 *
 * Rate limited: 10 requests per 15 minutes per IP (see AUTH_RATE_LIMIT).
 */
export const POST = withRateLimit('auth:signin', AUTH_RATE_LIMIT)(
    async (req: NextRequest) => {
        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return NextResponse.json(
                { error: 'Malformed request body' },
                { status: 400 }
            );
        }

        const parsed = signInSchema.safeParse(body);

        if (!parsed.success) {
            return NextResponse.json(
                { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
                { status: 400 }
            );
        }

        // Resolve the redirect target before authenticating so a loop is
        // short-circuited without creating a session.
        const rawBody = (body ?? {}) as Record<string, unknown>;
        const requestedTarget = normalizeRedirectTarget(rawBody.redirectTo);
        const redirectHops = parseRedirectHops(rawBody.redirectHops);

        if (redirectHops >= MAX_REDIRECT_HOPS) {
            return NextResponse.json(
                {
                    error: 'Redirect loop detected',
                    code: 'REDIRECT_LOOP',
                    redirectTo: DEFAULT_REDIRECT_TARGET,
                },
                { status: 400 }
            );
        }

        const redirectTo = requestedTarget ?? DEFAULT_REDIRECT_TARGET;

        let result: Awaited<ReturnType<typeof authService.signIn>>;
        try {
            result = await authService.signIn(parsed.data.email, parsed.data.password);
        } catch (err) {
            const code = (err as { code?: string } | null)?.code?.toUpperCase();
            const status = mapAuthErrorStatus({ code });

            if (status === 504) {
                return NextResponse.json(
                    { error: 'Authentication timed out', code: 'TIMEOUT', retryable: true },
                    { status: 504 }
                );
            }

            if (status === 503) {
                return NextResponse.json(
                    { error: 'Authentication temporarily unavailable', code: 'UNAVAILABLE', retryable: true },
                    { status: 503 }
                );
            }

            return NextResponse.json(
                { error: 'Authentication failed', code: 'AUTH_FAILED' },
                { status: 401 }
            );
        }

        if (result.error) {
            const status = mapAuthErrorStatus(result.error);

            if (status === 504) {
                return NextResponse.json(
                    { error: 'Authentication timed out', code: 'TIMEOUT', retryable: true },
                    { status: 504 }
                );
            }

            if (status === 503) {
                return NextResponse.json(
                    { error: 'Authentication temporarily unavailable', code: 'UNAVAILABLE', retryable: true },
                    { status: 503 }
                );
            }

            if (status === 403) {
                return NextResponse.json(
                    { error: 'Access denied', code: 'ACCESS_DENIED' },
                    { status: 403 }
                );
            }

            return NextResponse.json(
                { error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' },
                { status: 401 }
            );
        }

        if (!result.user || !result.session) {
            return NextResponse.json({ error: 'Authentication failed' }, { status: 500 });
        }

        return NextResponse.json({
            user: result.user,
            session: result.session,
            redirectTo,
            redirectHops: redirectHops + 1,
        });
    }
);