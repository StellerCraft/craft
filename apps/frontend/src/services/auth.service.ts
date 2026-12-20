import { createClient } from '@/lib/supabase/server';
import type { User, AuthResult, ProfileUpdate } from '@craft/types';

const DEFAULT_APP_URL = 'http://localhost:3000';
const DEFAULT_POST_RESET_PATH = '/app/settings';
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_TIMEOUT_MS = 10_000;

export class AuthService {
    private readonly redirectHistory = new Map<string, number>();

    /**
     * Validate a redirect target so it can only point to a safe, same-origin path.
     * Returns null when the target is malformed, external, or otherwise unsafe.
     */
    private sanitizeRedirectTarget(target: string | null | undefined): string | null {
        if (!target || typeof target !== 'string') {
            return null;
        }

        const trimmed = target.trim();
        if (!trimmed) {
            return null;
        }

        // Reject protocol-relative and absolute URLs to prevent open redirects.
        if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) {
            return null;
        }

        if (!trimmed.startsWith('/')) {
            return null;
        }

        // Reject control characters and backslashes that can be normalized into hosts.
        if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) {
            return null;
        }

        return trimmed;
    }

    /**
     * Build a validated redirect URL for auth flows, bounding repeated redirects
     * to avoid redirect loops.
     */
    private buildRedirectUrl(nextPath?: string | null): string {
        const base = (process.env.NEXT_PUBLIC_APP_URL ?? DEFAULT_APP_URL).replace(/\/+$/, '');
        const safeNext = this.sanitizeRedirectTarget(nextPath) ?? DEFAULT_POST_RESET_PATH;

        const hops = this.redirectHistory.get(safeNext) ?? 0;
        if (hops >= MAX_REDIRECT_HOPS) {
            this.redirectHistory.delete(safeNext);
            return `${base}/auth/callback?next=${encodeURIComponent(DEFAULT_POST_RESET_PATH)}`;
        }
        this.redirectHistory.set(safeNext, hops + 1);

        return `${base}/auth/callback?next=${encodeURIComponent(safeNext)}`;
    }

    /**
     * Reset redirect-loop tracking, e.g. after a successful auth transition.
     */
    resetRedirectGuard(): void {
        this.redirectHistory.clear();
    }

    /**
     * Wrap a promise with a timeout so auth calls cannot hang indefinitely.
     */
    private async withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                promise,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('AUTH_TIMEOUT')), ms);
                }),
            ]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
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
     * Idempotent and safe to retry: malformed input is rejected and provider
     * errors are sanitized so no internal payloads leak to callers.
     */
    async resetPassword(email: string, nextPath?: string | null): Promise<void> {
        const normalizedEmail = typeof email === 'string' ? email.trim() : '';
        if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
            throw new Error('INVALID_EMAIL');
        }

        const supabase = createClient();
        const redirectTo = this.buildRedirectUrl(nextPath);

        try {
            const { error } = await this.withTimeout(
                supabase.auth.resetPasswordForEmail(normalizedEmail, { redirectTo }),
                REDIRECT_TIMEOUT_MS,
            );

            if (error) {
                throw new Error(this.getReadableResetErrorMessage(error.message));
            }
        } catch (err) {
            if (err instanceof Error && err.message === 'AUTH_TIMEOUT') {
                throw new Error('Password reset request timed out. Please try again.');
            }
            if (err instanceof Error && err.message.startsWith('INVALID_EMAIL')) {
                throw err;
            }
            throw new Error('Unable to send password reset email. Please try again.');
        }
    }

    /**
     * Sanitize password-reset provider errors into safe, user-facing messages.
     */
    private getReadableResetErrorMessage(message: string): string {
        if (message.includes('rate limit') || message.includes('Too many')) {
            return 'Too many password reset attempts. Please wait and try again.';
        }
        if (message.includes('User not found') || message.includes('not found')) {
            return 'If an account exists for that email, a reset link has been sent.';
        }
        return 'Unable to send password reset email. Please try again.';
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
