import { createClient } from '@/lib/supabase/server';
import type { User, AuthResult, ProfileUpdate } from '@craft/types';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_APP_URL = 'http://localhost:3000';
const DEFAULT_POST_RESET_PATH = '/app/settings';
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_TIMEOUT_MS = 10_000;

type ValidationResult = { ok: true; value: string } | { ok: false; code: string; message: string };

export class AuthService {
    private readonly timeoutMs: number;
    private readonly inFlight = new Set<string>();
    private readonly redirectHistory = new Map<string, number>();

    constructor(options: { timeoutMs?: number } = {}) {
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    }

    /**
     * Normalize and validate an email address deterministically.
     */
    private validateEmail(input: unknown): ValidationResult {
        if (typeof input !== 'string') {
            return { ok: false, code: 'INVALID_EMAIL', message: 'Email must be a string.' };
        }
        const value = input.trim().toLowerCase();
        if (value.length === 0) {
            return { ok: false, code: 'EMAIL_REQUIRED', message: 'Email is required.' };
        }
        if (value.length > 254 || !EMAIL_PATTERN.test(value)) {
            return { ok: false, code: 'INVALID_EMAIL', message: 'Please enter a valid email address.' };
        }
        return { ok: true, value };
    }

    /**
     * Validate a password deterministically.
     */
    private validatePassword(input: unknown): ValidationResult {
        if (typeof input !== 'string') {
            return { ok: false, code: 'INVALID_PASSWORD', message: 'Password must be a string.' };
        }
        if (input.length === 0) {
            return { ok: false, code: 'PASSWORD_REQUIRED', message: 'Password is required.' };
        }
        if (input.length < MIN_PASSWORD_LENGTH) {
            return {
                ok: false,
                code: 'WEAK_PASSWORD',
                message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
            };
        }
        return { ok: true, value: input };
    }

    /**
     * Run an async auth operation with a timeout and normalized error handling.
     */
    private async withTimeout<T>(
        operation: () => PromiseLike<{ data: T; error: unknown }>,
        fallbackCode: string,
    ): Promise<{ data: T | null; error: { code: string; message: string } | null }> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const result = await Promise.race([
                Promise.resolve(operation()),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        reject(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' }));
                    }, this.timeoutMs);
                }),
            ]);

            if (result.error) {
                return { data: null, error: this.normalizeError(result.error, fallbackCode) };
            }
            return { data: result.data, error: null };
        } catch (err) {
            return { data: null, error: this.normalizeError(err, fallbackCode) };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * Map provider/network errors to safe, user-facing codes and messages.
     */
    private normalizeError(err: unknown, fallbackCode: string): { code: string; message: string } {
        const raw = err as { code?: unknown; message?: unknown; status?: unknown } | null;
        const message = typeof raw?.message === 'string' ? raw.message : '';
        const code = typeof raw?.code === 'string' ? raw.code : '';
        const status = typeof raw?.status === 'number' ? raw.status : undefined;

        if (code === 'TIMEOUT' || /timed? ?out/i.test(message)) {
            return { code: 'TIMEOUT', message: 'The request timed out. Please try again.' };
        }
        if (status === 401 || status === 403 || code === 'not_authorized' || /not authorized|forbidden|denied/i.test(message)) {
            return { code: 'ACCESS_DENIED', message: 'You are not authorized to perform this action.' };
        }
        if (/invalid login credentials/i.test(message)) {
            return { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password. Please try again.' };
        }
        if (/email not confirmed/i.test(message)) {
            return { code: 'EMAIL_NOT_CONFIRMED', message: 'Please confirm your email address before signing in.' };
        }
        if (/user already registered/i.test(message)) {
            return { code: 'USER_EXISTS', message: 'An account with this email already exists.' };
        }
        return {
            code: code || fallbackCode,
            message: message || 'An unexpected error occurred. Please try again.',
        };
    }

    /**
     * Prevent duplicate submissions for the same operation key.
     */
    private async runOnce<T>(key: string, fn: () => Promise<T>): Promise<T> {
        if (this.inFlight.has(key)) {
            throw Object.assign(new Error('Request already in progress'), { code: 'DUPLICATE_REQUEST' });
        }
        this.inFlight.add(key);
        try {
            return await fn();
        } finally {
            this.inFlight.delete(key);
        }
    }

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
    private async withTimeoutPromise<T>(promise: Promise<T>, ms: number = REDIRECT_TIMEOUT_MS): Promise<T> {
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
        const emailResult = this.validateEmail(email);
        if (!emailResult.ok) {
            return { user: null, session: null, error: { code: emailResult.code, message: emailResult.message } };
        }
        const passwordResult = this.validatePassword(password);
        if (!passwordResult.ok) {
            return { user: null, session: null, error: { code: passwordResult.code, message: passwordResult.message } };
        }

        const normalizedEmail = emailResult.value;
        const normalizedPassword = passwordResult.value;

        try {
            return await this.runOnce(`signUp:${normalizedEmail}`, async () => {
                const supabase = createClient();

                const { data, error } = await this.withTimeout(
                    () => supabase.auth.signUp({ email: normalizedEmail, password: normalizedPassword }),
                    'SIGNUP_ERROR',
                );

                if (error) {
                    return { user: null, session: null, error };
                }
                if (!data?.user) {
                    return {
                        user: null,
                        session: null,
                        error: { code: 'NO_USER', message: 'User creation failed' },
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
                            message: 'Unable to create user profile. Please try again.',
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
            });
        } catch (err) {
            return { user: null, session: null, error: this.normalizeError(err, 'SIGNUP_ERROR') };
        }
    }

    /**
     * Sign in an existing user
     */
    async signIn(email: string, password: string): Promise<AuthResult> {
        const emailResult = this.validateEmail(email);
        if (!emailResult.ok) {
            return { user: null, session: null, error: { code: emailResult.code, message: emailResult.message } };
        }
        if (typeof password !== 'string' || password.length === 0) {
            return {
                user: null,
                session: null,
                error: { code: 'PASSWORD_REQUIRED', message: 'Password is required.' },
            };
        }

        const normalizedEmail = emailResult.value;

        try {
            return await this.runOnce(`signIn:${normalizedEmail}`, async () => {
                const supabase = createClient();

                const { data, error } = await this.withTimeout(
                    () => supabase.auth.signInWithPassword({ email: normalizedEmail, password }),
                    'SIGNIN_ERROR',
                );

                if (error) {
                    return { user: null, session: null, error };
                }
                if (!data?.user) {
                    return {
                        user: null,
                        session: null,
                        error: { code: 'NO_USER', message: 'Sign in failed' },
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
            });
        } catch (err) {
            return { user: null, session: null, error: this.normalizeError(err, 'SIGNIN_ERROR') };
        }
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
            const emailResult = this.validateEmail(updates.email);
            if (!emailResult.ok) {
                throw Object.assign(new Error(emailResult.message), { code: emailResult.code });
            }
            const { error } = await supabase.auth.updateUser({
                email: emailResult.value,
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
        const emailResult = this.validateEmail(email);
        if (!emailResult.ok) {
            throw Object.assign(new Error(emailResult.message), { code: emailResult.code });
        }

        const supabase = createClient();
        const redirectTo = `${process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'}/auth/callback?next=/app/settings`;

        const { error } = await supabase.auth.resetPasswordForEmail(emailResult.value, {
            redirectTo,
        });

        if (error) {
            throw new Error(error.message);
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
