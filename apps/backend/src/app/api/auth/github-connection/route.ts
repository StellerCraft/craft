/**
 * PATCH /api/auth/github-connection
 *
 * Sets or clears the GitHub connection on the authenticated user's profile.
 *
 * Connect:   { "connected": true,  "username": "octocat" }
 * Disconnect:{ "connected": false }
 *
 * Only the server should call this — the client never writes github_connected
 * directly. The route is intentionally separate from PATCH /api/auth/profile
 * so the connection state change is explicit and auditable.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withAuth } from '@/lib/api/with-auth';

// GitHub usernames: 1-39 chars, alphanumeric or single hyphens, cannot start/end
// with a hyphen or contain consecutive hyphens. Normalize surrounding whitespace
// before validation so accidental padding does not cause spurious failures.
// Rejecting malformed usernames here prevents a partial GitHub setup from being
// persisted.
const githubUsernameSchema = z
    .string()
    .trim()
    .min(1)
    .max(39)
    .regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9]))*$/, 'Invalid GitHub username');

const schema = z.discriminatedUnion('connected', [
    z.object({ connected: z.literal(true), username: githubUsernameSchema }),
    z.object({ connected: z.literal(false) }),
]);

export const PATCH = withAuth(async (req: NextRequest, { user, supabase }) => {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }

    const parsed = schema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }

    const update = parsed.data.connected
        ? { github_connected: true, github_username: parsed.data.username }
        : { github_connected: false, github_username: null };

    const { data, error } = await supabase
        .from('profiles')
        .update(update)
        .eq('id', user.id)
        .select('github_connected, github_username')
        .maybeSingle();

    if (error) {
        return NextResponse.json({ error: 'Failed to update GitHub connection' }, { status: 500 });
    }

    // No profile row was updated (e.g. missing profile) — treat as a conflict
    // rather than silently reporting success for a partial setup.
    if (!data) {
        return NextResponse.json({ error: 'Profile not found' }, { status: 404 });
    }

    return NextResponse.json({
        githubConnected: data.github_connected,
        githubUsername: data.github_username ?? null,
    });
});
