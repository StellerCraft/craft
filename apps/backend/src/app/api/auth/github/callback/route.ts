/**
 * GET /api/auth/github/callback
 *
 * Completes the GitHub OAuth / App installation flow.
 *
 * Expected query parameters (GitHub redirects these automatically):
 *   code          — one-time OAuth authorisation code
 *   state         — opaque value echoed back from the initial authorise request;
 *                   must match the value stored in the `github_oauth_state` cookie
 *                   to prevent CSRF attacks
 *   installation_id — present when the user installs the GitHub App (optional)
 *   setup_action    — "install" | "update" when installation_id is present (optional)
 *
 * Flow:
 *   1. Validate state cookie (CSRF guard)
 *   2. Exchange code for an access token via GitHub's token endpoint
 *   3. Validate OAuth scopes — token must grant `repo` and `read:user`
 *   4. Fetch the authenticated user's GitHub login
 *   5. Encrypt the token with AES-256-GCM and persist github_connected,
 *      github_username, and github_token_encrypted on the profile row
 *   6. Clear the state cookie and redirect to /app?github=connected
 *
 * Partial GitHub setup:
 *   When GitHub redirects with `installation_id`/`setup_action` but no `code`
 *   (e.g. the user installed the App but the OAuth authorisation was denied or
 *   abandoned), the callback must not fail with `missing_code`. Instead it
 *   clears the state cookie and redirects to /app?github=partial so the UI can
 *   prompt the user to finish connecting their GitHub account.
 *
 * Error redirects:
 *   /app?github=error&reason=<reason>
 *
 * Reasons:
 *   missing_code        — no `code` param in the callback URL
 *   state_mismatch      — CSRF state check failed
 *   access_denied       — user denied the GitHub authorisation request
 *   token_exchange      — GitHub rejected the code exchange
 *   insufficient_scopes — token is missing required repository scopes
 *   user_fetch          — could not retrieve GitHub user info
 *   unauthenticated     — no active Craft session
 *   db_error            — profile update failed
 *
 * Required GitHub OAuth scopes:
 *   repo       — full repository access (create, push, webhooks)
 *   read:user  — read authenticated user profile
 *
 * Feature: github-oauth-callback
 * Issue branch: issue-083-create-the-github-oauth-callback-route
 * Scope validation: issue-122-github-oauth-scope-validation
 */

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { encryptToken } from '@/lib/github/token-encryption';
import { fetchAndValidateScopes } from '@/lib/github/scope-validator';

const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const STATE_COOKIE = 'github_oauth_state';
const GITHUB_FETCH_TIMEOUT_MS = 10_000;

function redirectError(base: string, reason: string): NextResponse {
    return NextResponse.redirect(`${base}/app?github=error&reason=${reason}`);
}

/**
 * GitHub App installation IDs are positive integers. GitHub may echo the value
 * as a string, an empty string, or omit it entirely depending on the flow.
 * Returns a normalised numeric string, or null when the value is absent or
 * malformed so callers can safely ignore it instead of persisting garbage.
 */
function parseInstallationId(raw: string | null): string | null {
    if (raw === null) return null;
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    // Guard against values that exceed Number.MAX_SAFE_INTEGER.
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) return null;
    return String(parsed);
}

function clearStateCookie(response: NextResponse): NextResponse {
    response.cookies.set(STATE_COOKIE, '', { maxAge: 0, path: '/' });
    return response;
}

function redirectErrorAndClear(base: string, reason: string): NextResponse {
    return clearStateCookie(redirectError(base, reason));
}

function redirectPartial(base: string): NextResponse {
    const response = NextResponse.redirect(`${base}/app?github=partial`);
    return clearStateCookie(response);
}

export async function GET(req: NextRequest): Promise<NextResponse> {
    const { searchParams, origin } = new URL(req.url);

    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const rawInstallationId = searchParams.get('installation_id');
    const setupAction = searchParams.get('setup_action');

    // ── 1. Require code ───────────────────────────────────────────────────────
    // A GitHub App installation redirect carries installation_id/setup_action
    // but no OAuth code. Treat that as a partial setup rather than an error so
    // the user can complete the OAuth connection from the app.
    if (!code) {
        if (installationId || setupAction) {
            return redirectPartial(origin);
        }
        return redirectErrorAndClear(origin, 'missing_code');
    }

    // ── 3. CSRF state check ───────────────────────────────────────────────────
    const storedState = req.cookies.get(STATE_COOKIE)?.value;
    if (!storedState || !state || storedState !== state) {
        return redirectErrorAndClear(origin, 'state_mismatch');
    }

    // ── 2b. Validate optional installation parameters ─────────────────────────
    // Malformed installation_id values are ignored rather than failing the
    // whole OAuth flow; the installation can be reconciled later.
    const installationId = parseInstallationId(rawInstallationId);
    const validSetupAction =
        setupAction === 'install' || setupAction === 'update' ? setupAction : null;

    // ── 3. Exchange code for access token ─────────────────────────────────────
    let accessToken: string;
    try {
        const tokenRes = await fetch(GITHUB_TOKEN_URL, {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                client_id: process.env.GITHUB_CLIENT_ID,
                client_secret: process.env.GITHUB_CLIENT_SECRET,
                code,
            }),
            signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
        });

        if (!tokenRes.ok) {
            return redirectErrorAndClear(origin, 'token_exchange');
        }

        const tokenData = (await tokenRes.json()) as {
            access_token?: string;
            error?: string;
        };

        if (!tokenData.access_token) {
            return redirectErrorAndClear(origin, 'token_exchange');
        }

        accessToken = tokenData.access_token;
    } catch {
        return redirectErrorAndClear(origin, 'token_exchange');
    }

    // ── 5. Validate OAuth scopes ──────────────────────────────────────────────
    // The token must grant `repo` and `read:user` before any deployment work
    // is attempted. Missing scopes redirect to re-authorization rather than
    // surfacing a mid-deployment failure.
    let scopeResult: Awaited<ReturnType<typeof fetchAndValidateScopes>>;
    try {
        scopeResult = await fetchAndValidateScopes(accessToken);
    } catch {
        return redirectErrorAndClear(origin, 'insufficient_scopes');
    }

    if (!scopeResult || !scopeResult.valid) {
        const missing = Array.isArray(scopeResult?.missingScopes)
            ? scopeResult.missingScopes.filter(Boolean).join(',')
            : '';
        const reason = missing
            ? `insufficient_scopes&missing=${encodeURIComponent(missing)}`
            : 'insufficient_scopes';
        return redirectErrorAndClear(origin, reason);
    }

    // ── 6. Fetch GitHub username ──────────────────────────────────────────────
    let githubUsername: string;
    try {
        const userRes = await fetch(GITHUB_USER_URL, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                Accept: 'application/vnd.github+json',
            },
            signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
        });

        if (!userRes.ok) {
            return redirectErrorAndClear(origin, 'user_fetch');
        }

        const userData = (await userRes.json()) as { login?: string };
        if (!userData.login || typeof userData.login !== 'string') {
            return redirectErrorAndClear(origin, 'user_fetch');
        }

        githubUsername = userData.login;
    } catch {
        return redirectErrorAndClear(origin, 'user_fetch');
    }

    // ── 7. Require an active Craft session ────────────────────────────────────
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return redirectErrorAndClear(origin, 'unauthenticated');
    }

    // ── 7. Persist connection on the profile ──────────────────────────────────
    const profileUpdate: Record<string, unknown> = {
        github_connected: true,
        github_username: githubUsername,
        github_token_encrypted: encryptToken(accessToken),
        updated_at: new Date().toISOString(),
    };

    // Only persist installation metadata when GitHub supplied a valid value.
    if (installationId !== null) {
        profileUpdate.github_installation_id = installationId;
    }
    if (validSetupAction !== null) {
        profileUpdate.github_setup_action = validSetupAction;
    }

    const { error: dbError } = await supabase
        .from('profiles')
        .update(profileUpdate)
        .eq('id', user.id);

    if (dbError) {
        return redirectErrorAndClear(origin, 'db_error');
    }

    // ── 9. Clear state cookie and redirect to success ─────────────────────────
    const response = NextResponse.redirect(`${origin}/app?github=connected`);
    return clearStateCookie(response);
}
