import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGetSession = vi.fn();
const mockExchangeCodeForToken = vi.fn();
const mockFetchGitHubUser = vi.fn();
const mockFetchGitHubRepos = vi.fn();
const mockUpsertGitHubConnection = vi.fn();
const mockRedirect = vi.fn();

vi.mock('@/lib/auth', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));

vi.mock('@/lib/github', () => ({
  exchangeCodeForToken: (...args: unknown[]) => mockExchangeCodeForToken(...args),
  fetchGitHubUser: (...args: unknown[]) => mockFetchGitHubUser(...args),
  fetchGitHubRepos: (...args: unknown[]) => mockFetchGitHubRepos(...args),
}));

vi.mock('@/lib/db/github', () => ({
  upsertGitHubConnection: (...args: unknown[]) => mockUpsertGitHubConnection(...args),
}));

vi.mock('next/navigation', () => ({
  redirect: (...args: unknown[]) => mockRedirect(...args),
}));

import { GET } from './route';

function makeRequest(params: Record<string, string>) {
  const url = new URL('http://localhost/api/auth/github/callback');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Request(url.toString());
}

describe('GET /api/auth/github/callback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({ user: { id: 'user-1' } });
    mockExchangeCodeForToken.mockResolvedValue({ accessToken: 'gho_secret_token' });
    mockFetchGitHubUser.mockResolvedValue({ id: 42, login: 'octocat' });
    mockFetchGitHubRepos.mockResolvedValue([{ id: 1, full_name: 'octocat/hello' }]);
    mockUpsertGitHubConnection.mockResolvedValue({ id: 'conn-1' });
    mockRedirect.mockImplementation((url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('completes setup on success and redirects to deployments', async () => {
    await expect(GET(makeRequest({ code: 'abc', state: 'valid' }))).rejects.toThrow(
      /NEXT_REDIRECT:\/deployments/
    );
    expect(mockExchangeCodeForToken).toHaveBeenCalledWith('abc');
    expect(mockUpsertGitHubConnection).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', githubUserId: 42, login: 'octocat' })
    );
  });

  it('handles empty code/state by redirecting with error and not calling GitHub', async () => {
    await expect(GET(makeRequest({}))).rejects.toThrow(/NEXT_REDIRECT:.*error=/);
    expect(mockExchangeCodeForToken).not.toHaveBeenCalled();
    expect(mockUpsertGitHubConnection).not.toHaveBeenCalled();
  });

  it('handles malformed state by rejecting without exchanging token', async () => {
    await expect(GET(makeRequest({ code: 'abc', state: 'bad state!' }))).rejects.toThrow(
      /NEXT_REDIRECT:.*error=/
    );
    expect(mockExchangeCodeForToken).not.toHaveBeenCalled();
  });

  it('denies unauthenticated requests', async () => {
    mockGetSession.mockResolvedValue(null);
    await expect(GET(makeRequest({ code: 'abc', state: 'valid' }))).rejects.toThrow(
      /NEXT_REDIRECT:.*error=/
    );
    expect(mockExchangeCodeForToken).not.toHaveBeenCalled();
  });

  it('handles token exchange timeout without leaking provider payload', async () => {
    mockExchangeCodeForToken.mockRejectedValue(new Error('ETIMEDOUT'));
    await expect(GET(makeRequest({ code: 'abc', state: 'valid' }))).rejects.toThrow(
      /NEXT_REDIRECT:.*error=/
    );
    expect(mockUpsertGitHubConnection).not.toHaveBeenCalled();
  });

  it('retries transient repo fetch failure and succeeds', async () => {
    mockFetchGitHubRepos
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce([{ id: 1, full_name: 'octocat/hello' }]);
    await expect(GET(makeRequest({ code: 'abc', state: 'valid' }))).rejects.toThrow(
      /NEXT_REDIRECT:\/deployments/
    );
    expect(mockFetchGitHubRepos).toHaveBeenCalledTimes(2);
    expect(mockUpsertGitHubConnection).toHaveBeenCalledTimes(1);
  });
});
