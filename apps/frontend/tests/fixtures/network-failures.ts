/** Reusable deterministic network failure responses for frontend tests. */
export const networkFailureFixtures = {
  offline: () => Promise.reject(new TypeError('Failed to fetch')),
  serverError: () => Promise.resolve(new Response(JSON.stringify({ error: 'Service unavailable' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  })),
  timeout: () => Promise.reject(new DOMException('The operation timed out', 'TimeoutError')),
};
