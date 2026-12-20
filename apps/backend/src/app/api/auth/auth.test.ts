import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockSignUp = vi.fn();
const mockSignIn = vi.fn();
vi.mock('@/services/auth.service', () => ({
    authService: { signUp: mockSignUp, signIn: mockSignIn },
}));

const fakeUser = { id: 'u1', email: 'a@b.com', subscriptionTier: 'free', githubConnected: false, createdAt: new Date() };
const fakeSession = { accessToken: 'tok', refreshToken: 'ref', expiresAt: new Date() };
const successResult = { user: fakeUser, session: fakeSession, error: null };

const post = (url: string, body: unknown) =>
    new NextRequest(`http://localhost${url}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
    });

// ── signup ────────────────────────────────────────────────────────────────────
describe('POST /api/auth/signup', () => {
    beforeEach(() => vi.clearAllMocks());

    it('returns 400 for invalid input', async () => {
        const { POST } = await import('./signup/route');
        const res = await POST(post('/api/auth/signup', { email: 'bad', password: '123' }));
        expect(res.status).toBe(400);
        expect((await res.json()).details).toBeDefined();
    });

    it('returns 400 for empty input', async () => {
        const { POST } = await import('./signup/route');
        const res = await POST(post('/api/auth/signup', {}));
        expect(res.status).toBe(400);
        expect((await res.json()).details).toBeDefined();
        expect(mockSignUp).not.toHaveBeenCalled();
    });

    it('returns 400 for malformed JSON body', async () => {
        const { POST } = await import('./signup/route');
        const req = new NextRequest('http://localhost/api/auth/signup', {
            method: 'POST',
            body: '{not-json',
            headers: { 'Content-Type': 'application/json' },
        });
        const res = await POST(req);
        expect(res.status).toBe(400);
        expect(mockSignUp).not.toHaveBeenCalled();
    });

    it('returns 400 when service returns an error', async () => {
        mockSignUp.mockResolvedValue({ user: null, session: null, error: { code: 'SIGNUP_ERROR', message: 'Email taken' } });
        const { POST } = await import('./signup/route');
        const res = await POST(post('/api/auth/signup', { email: 'a@b.com', password: 'password123' }));
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('Email taken');
    });

    it('returns 409 on profile creation error', async () => {
        mockSignUp.mockResolvedValue({ user: null, session: null, error: { code: 'PROFILE_CREATION_ERROR', message: 'duplicate key' } });
        const { POST } = await import('./signup/route');
        const res = await POST(post('/api/auth/signup', { email: 'a@b.com', password: 'password123' }));
        expect(res.status).toBe(409);
    });

    it('returns 201 with user and session on success', async () => {
        mockSignUp.mockResolvedValue(successResult);
        const { POST } = await import('./signup/route');
        const res = await POST(post('/api/auth/signup', { email: 'a@b.com', password: 'password123' }));
        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.user.id).toBe('u1');
        expect(body.session.accessToken).toBe('tok');
    });

    it('returns 500 when signup service times out', async () => {
        mockSignUp.mockRejectedValue(new Error('Request timed out'));
        const { POST } = await import('./signup/route');
        const res = await POST(post('/api/auth/signup', { email: 'a@b.com', password: 'password123' }));
        expect(res.status).toBe(500);
        expect((await res.json()).error).toBeDefined();
    });

    it('allows retry after a transient signup failure', async () => {
        mockSignUp.mockResolvedValueOnce({ user: null, session: null, error: { code: 'SIGNUP_ERROR', message: 'Temporary failure' } });
        mockSignUp.mockResolvedValueOnce(successResult);
        const { POST } = await import('./signup/route');
        const first = await POST(post('/api/auth/signup', { email: 'a@b.com', password: 'password123' }));
        expect(first.status).toBe(400);
        const second = await POST(post('/api/auth/signup', { email: 'a@b.com', password: 'password123' }));
        expect(second.status).toBe(201);
        expect(mockSignUp).toHaveBeenCalledTimes(2);
    });
});

// ── signin ────────────────────────────────────────────────────────────────────
describe('POST /api/auth/signin', () => {
    beforeEach(() => vi.clearAllMocks());

    it('returns 400 for invalid input', async () => {
        const { POST } = await import('./signin/route');
        const res = await POST(post('/api/auth/signin', { email: 'bad' }));
        expect(res.status).toBe(400);
    });

    it('returns 400 for empty input', async () => {
        const { POST } = await import('./signin/route');
        const res = await POST(post('/api/auth/signin', {}));
        expect(res.status).toBe(400);
        expect((await res.json()).details).toBeDefined();
        expect(mockSignIn).not.toHaveBeenCalled();
    });

    it('returns 400 for malformed JSON body', async () => {
        const { POST } = await import('./signin/route');
        const req = new NextRequest('http://localhost/api/auth/signin', {
            method: 'POST',
            body: '{not-json',
            headers: { 'Content-Type': 'application/json' },
        });
        const res = await POST(req);
        expect(res.status).toBe(400);
        expect(mockSignIn).not.toHaveBeenCalled();
    });

    it('returns 401 for invalid credentials', async () => {
        mockSignIn.mockResolvedValue({ user: null, session: null, error: { code: 'SIGNIN_ERROR', message: 'Invalid email or password.' } });
        const { POST } = await import('./signin/route');
        const res = await POST(post('/api/auth/signin', { email: 'a@b.com', password: 'wrong' }));
        expect(res.status).toBe(401);
        expect((await res.json()).error).toBe('Invalid email or password.');
    });

    it('returns 403 when signin is denied', async () => {
        mockSignIn.mockResolvedValue({ user: null, session: null, error: { code: 'SIGNIN_DENIED', message: 'Account access denied.' } });
        const { POST } = await import('./signin/route');
        const res = await POST(post('/api/auth/signin', { email: 'a@b.com', password: 'correct' }));
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe('Account access denied.');
    });

    it('returns 200 with user and session on success', async () => {
        mockSignIn.mockResolvedValue(successResult);
        const { POST } = await import('./signin/route');
        const res = await POST(post('/api/auth/signin', { email: 'a@b.com', password: 'correct' }));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.user.id).toBe('u1');
        expect(body.session.accessToken).toBe('tok');
    });

    it('returns 500 when signin service times out', async () => {
        mockSignIn.mockRejectedValue(new Error('Request timed out'));
        const { POST } = await import('./signin/route');
        const res = await POST(post('/api/auth/signin', { email: 'a@b.com', password: 'correct' }));
        expect(res.status).toBe(500);
        expect((await res.json()).error).toBeDefined();
    });

    it('allows retry after a transient signin failure', async () => {
        mockSignIn.mockResolvedValueOnce({ user: null, session: null, error: { code: 'SIGNIN_ERROR', message: 'Temporary failure' } });
        mockSignIn.mockResolvedValueOnce(successResult);
        const { POST } = await import('./signin/route');
        const first = await POST(post('/api/auth/signin', { email: 'a@b.com', password: 'correct' }));
        expect(first.status).toBe(401);
        const second = await POST(post('/api/auth/signin', { email: 'a@b.com', password: 'correct' }));
        expect(second.status).toBe(200);
        expect(mockSignIn).toHaveBeenCalledTimes(2);
    });
});
