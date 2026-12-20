import { createClient } from '@/lib/supabase/server';
import type { User, AuthResult, ProfileUpdate } from '@craft/types';

/** Maximum number of redirects allowed within a single redirect window. */
const MAX_REDIRECTS_PER_WINDOW = 3;
/** Length of the redirect window in milliseconds. */
const REDIRECT_WINDOW_MS = 60_000;
/** Default post-auth landing route. */
const DEFAULT_REDIRECT_TARGET = '/app';
/** Default post-reset landing route. */
const DEFAULT_RESET_REDIRECT_TARGET = '/app/settings';
/** Minimum acceptable password length for reset completion. */
const MIN_PASSWORD_LENGTH = 8;

export interface RedirectValidationResult {
    allowed: boolean;
    target: string;
    reason?: 'empty' | 'malformed' | 'not_allowed' | 'loop_detected';
}

export interface ResetCompletionResult {
    success: boolean;
    error?: {
        code: string;
        message: string;
    };
}

export class AuthService {
    /** Tracks recent redirects per session key to bound redirect loops. */
    private readonly redirectHistory = new Map<string, number[]>();

    /**
     * Validate a redirect/callback target against the allowlist and bound
     * repeated redirects so session state and target routes cannot disagree
     * into a loop. Never throws; returns a sanitized result.
     */
    validateRedirectTarget(
        rawTarget: string | null | undefined,
        sessionKey: string,
        now: number = Date.now()
    ): RedirectValidationResult {
        if (rawTarget === null || rawTarget === undefined || rawTarget.trim() === '') {
            return { allowed: true, target: DEFAULT_REDIRECT_TARGET };
        }

        const target = rawTarget.trim();

        // Reject protocol-relative, absolute, or backslash-prefixed targets.
        if (
            !target.startsWith('/') ||
            target.startsWith('//') ||
            target.startsWith('/\\') ||
            target.includes('\\') ||
            /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)
        ) {
            return { allowed: false, target: DEFAULT_REDIRECT_TARGET, reason: 'malformed' };
        }

        // Reject control characters and encoded newlines.
        if (/[\u0000-\u001F\u007F]/.test(target) || /%0[0-9a-fA-F]/.test(target)) {
            return { allowed: false, target: DEFAULT_REDIRECT_TARGET, reason: 'malformed' };
        }

        // Normalize path for allowlist comparison (strip query/hash).
        const pathOnly = target.split(/[?#]/)[0];
        const allowedPrefixes = ['/app', '/auth/callback', '/login'];
        const isAllowed = allowedPrefixes.some(
            (prefix) => pathOnly === prefix || pathOnly.startsWith(`${prefix}/`)
        );

        if (!isAllowed) {
            return { allowed: false, target: DEFAULT_REDIRECT_TARGET, reason: 'not_allowed' };
        }

        // Bound repeated redirects within the window.
        const history = (this.redirectHistory.get(sessionKey) ?? []).filter(
            (ts) => now - ts < REDIRECT_WINDOW_MS
        );
        if (history.length >= MAX_REDIRECTS_PER_WINDOW) {
            this.redirectHistory.set(sessionKey, history);
            return { allowed: false, target: DEFAULT_REDIRECT_TARGET, reason: 'loop_detected' };
        }
        history.push(now);
        this.redirectHistory.set(sessionKey, history);

        return { allowed: true, target };
    }

    /** Clear redirect history for a session key (e.g. after successful auth). */
    clearRedirectHistory(sessionKey: string): void {
        this.redirectHistory.delete(sessionKey);
    }
    /**
     * Sign up a new user with email and password
     */
    async signUp(email: string, password: string): Promise<AuthResult> {
        const supabase = createClient();

        const { data, error } = await supabase.auth.signUp({
            email,
            password,
        });

        if (error) {
            return {
                user: null,
                session: null,
                error: {
                    code: error.code || 'SIGNUP_ERROR',
                    message: error.message,
                },
            };
        }

        if (!data.user) {
            return {
                user: null,
                session: null,
                error: {
                    code: 'NO_USER',
                    message: 'User creation failed',
                },
            };
        }

        // Create profile record
        const { error: profileError } = await supabase.from('profiles').insert({
            id: data.user.id,
            subscription_tier: 'free',
        });

        if (profileError) {
            return {
                user: null,
                session: null,
                error: {
                    code: 'PROFILE_CREATION_ERROR',
                    message: profileError.message,
                },
            };
        }

        return {
            user: {
                id: data.user.id,
                email: data.user.email!,
                createdAt: new Date(data.user.created_at),
                subscriptionTier: 'free',
                githubConnected: false,
                githubUsername: null,
            },
            session: data.session
                ? {
                    accessToken: data.session.access_token,
                    refreshToken: data.session.refresh_token,
                    expiresAt: new Date(data.session.expires_at! * 1000),
                }
                : null,
            error: null,
        };
    }

    /**
     * Sign in an existing user
     */
    async signIn(email: string, password: string): Promise<AuthResult> {
        const supabase = createClient();

        const { data, error } = await supabase.auth.signInWithPassword({
            email,
            password,
        });

        if (error) {
            return {
                user: null,
                session: null,
                error: {
                    code: error.code || 'SIGNIN_ERROR',
                    message: this.getReadableErrorMessage(error.message),
                },
            };
        }

        if (!data.user) {
            return {
                user: null,
                session: null,
                error: {
                    code: 'NO_USER',
                    message: 'Sign in failed',
                },
            };
        }

        // Get profile data
        const { data: profile } = await supabase
            .from('profiles')
            .select('subscription_tier, github_connected, github_username')
            .eq('id', data.user.id)
            .single();

        return {
            user: {
                id: data.user.id,
                email: data.user.email!,
                createdAt: new Date(data.user.created_at),
                subscriptionTier: profile?.subscription_tier || 'free',
                githubConnected: profile?.github_connected || false,
                githubUsername: profile?.github_username ?? null,
            },
            session: data.session
                ? {
                    accessToken: data.session.access_token,
                    refreshToken: data.session.refresh_token,
                    expiresAt: new Date(data.session.expires_at! * 1000),
                }
                : null,
            error: null,
        };
    }

    /**
     * Sign out the current user
     */
    async signOut(): Promise<void> {
        const supabase = createClient();
        await supabase.auth.signOut();
    }

    /**
     * Get the current authenticated user
     */
    async getCurrentUser(): Promise<User | null> {
        const supabase = createClient();

        const {
            data: { user },
        } = await supabase.auth.getUser();

        if (!user) {
            return null;
        }

        // Get profile data
        const { data: profile } = await supabase
            .from('profiles')
            .select('subscription_tier, github_connected, github_username')
            .eq('id', user.id)
            .single();

        return {
            id: user.id,
            email: user.email!,
            createdAt: new Date(user.created_at),
            subscriptionTier: profile?.subscription_tier || 'free',
            githubConnected: profile?.github_connected || false,
            githubUsername: profile?.github_username ?? null,
        };
    }

    /**
     * Update user profile
     */
    async updateProfile(userId: string, updates: ProfileUpdate): Promise<User> {
        const supabase = createClient();

        // Update auth user if email is being changed
        if (updates.email) {
            const { error } = await supabase.auth.updateUser({
                email: updates.email,
            });

            if (error) {
                throw new Error(`Failed to update email: ${error.message}`);
            }
        }

        // Get current user data
        const { data: user } = await supabase.auth.getUser();

        if (!user.user) {
            throw new Error('User not found');
        }

        // Get profile data
        const { data: profile } = await supabase
            .from('profiles')
            .select('subscription_tier, github_connected, github_username')
            .eq('id', userId)
            .single();

        return {
            id: user.user.id,
            email: updates.email || user.user.email!,
            createdAt: new Date(user.user.created_at),
            subscriptionTier: profile?.subscription_tier || 'free',
            githubConnected: profile?.github_connected || false,
            githubUsername: profile?.github_username ?? null,
        };
    }

    /**
     * Send a password-reset email via Supabase.
     * Supabase handles the token generation and email delivery.
     */
    async resetPassword(email: string): Promise<void> {
        const supabase = createClient();
        const redirectTo = `${process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'}/auth/callback?next=${DEFAULT_RESET_REDIRECT_TARGET}`;

        const { error } = await supabase.auth.resetPasswordForEmail(email, {
            redirectTo,
        });

        if (error) {
            throw new Error(error.message);
        }
    }

    /**
     * Complete a password reset deterministically.
     * Validates token/input state before mutation, makes retries idempotent,
     * and returns sanitized errors that never include tokens, passwords, or PII.
     */
    async completePasswordReset(
        token: string | null | undefined,
        newPassword: string | null | undefined
    ): Promise<ResetCompletionResult> {
        // Validate token state before any mutation.
        if (typeof token !== 'string' || token.trim() === '') {
            return {
                success: false,
                error: {
                    code: 'INVALID_TOKEN',
                    message: 'The reset link is invalid or has expired. Please request a new one.',
                },
            };
        }

        // Validate password input state before any mutation.
        if (typeof newPassword !== 'string' || newPassword.length === 0) {
            return {
                success: false,
                error: {
                    code: 'EMPTY_PASSWORD',
                    message: 'Please enter a new password.',
                },
            };
        }

        if (newPassword.length < MIN_PASSWORD_LENGTH) {
            return {
                success: false,
                error: {
                    code: 'WEAK_PASSWORD',
                    message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
                },
            };
        }

        const supabase = createClient();

        try {
            // Verify the recovery session/token before mutating.
            const { data: sessionData, error: sessionError } = await supabase.auth.verifyOtp({
                token: token.trim(),
                type: 'recovery',
            });

            if (sessionError || !sessionData?.user) {
                return {
                    success: false,
                    error: {
                        code: 'INVALID_TOKEN',
                        message: 'The reset link is invalid or has expired. Please request a new one.',
                    },
                };
            }

            const { error: updateError } = await supabase.auth.updateUser({
                password: newPassword,
            });

            if (updateError) {
                // Idempotent retry: if the password was already updated, treat as success.
                if (/same password/i.test(updateError.message)) {
                    return { success: true };
                }
                return {
                    success: false,
                    error: {
                        code: 'RESET_FAILED',
                        message: 'Unable to complete the password reset. Please try again.',
                    },
                };
            }

            return { success: true };
        } catch (err) {
            // Sanitize: never surface tokens, passwords, or PII.
            const isTimeout =
                err instanceof Error &&
                (/timeout/i.test(err.message) || /ETIMEDOUT/i.test(err.message));

            return {
                success: false,
                error: {
                    code: isTimeout ? 'TIMEOUT' : 'RESET_FAILED',
                    message: isTimeout
                        ? 'The request timed out. Please try again.'
                        : 'Unable to complete the password reset. Please try again.',
                },
            };
        }
    }

    /**
     * Convert technical error messages to user-friendly ones
     */
    private getReadableErrorMessage(message: string): string {
        if (message.includes('Invalid login credentials')) {
            return 'Invalid email or password. Please try again.';
        }
        if (message.includes('Email not confirmed')) {
            return 'Please confirm your email address before signing in.';
        }
        if (message.includes('User already registered')) {
            return 'An account with this email already exists.';
        }
        return message;
    }
}

// Export singleton instance
export const authService = new AuthService();
