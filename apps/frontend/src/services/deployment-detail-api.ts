import type {
  DeploymentDetail,
  DeploymentLogsQuery,
  DeploymentLogsResponse,
  DeploymentStatusSnapshot,
} from '@/types/deployment';

export interface DeploymentActionResponse {
  success: boolean;
  deploymentId: string;
  message?: string;
}

export type DeploymentApiErrorCode =
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'NETWORK'
  | 'MALFORMED_RESPONSE'
  | 'EMPTY_RESPONSE'
  | 'DENIED';

export class DeploymentApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly code: DeploymentApiErrorCode;
  readonly requestId?: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    status: number,
    body: unknown,
    options: {
      code?: DeploymentApiErrorCode;
      requestId?: string;
      retryable?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'DeploymentApiError';
    this.status = status;
    this.body = body;
    this.code = options.code ?? 'HTTP_ERROR';
    this.requestId = options.requestId;
    this.retryable = options.retryable ?? false;
  }
}

export interface DeploymentRequestOptions {
  /** Cancels the in-flight request (and any pending retry backoff). */
  signal?: AbortSignal;
  /** Caller-supplied identity used to correlate and discard stale responses. */
  requestId?: string;
  /** Per-attempt timeout in milliseconds. Defaults to 10s. */
  timeoutMs?: number;
  /** Maximum number of retries for transient failures. Defaults to 2. */
  maxRetries?: number;
  /** Base backoff delay in milliseconds. Defaults to 250ms. */
  retryDelayMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_ERROR_MESSAGE_LENGTH = 200;

function normalizeErrorMessage(payload: unknown, fallback = 'Request failed'): string {
  let message = fallback;

  if (typeof payload === 'object' && payload && 'error' in payload) {
    const candidate = (payload as { error?: unknown }).error;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      message = candidate;
    }
  } else if (typeof payload === 'string' && payload.trim().length > 0) {
    message = payload;
  }

  // Never surface raw provider payloads or unbounded strings to callers/logs.
  const trimmed = message.trim().replace(/\s+/g, ' ');
  return trimmed.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${trimmed.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
    : trimmed;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function createAbortError(requestId?: string): DeploymentApiError {
  return new DeploymentApiError('Request was cancelled', 0, null, {
    code: 'ABORTED',
    requestId,
    retryable: false,
  });
}

function createTimeoutError(timeoutMs: number, requestId?: string): DeploymentApiError {
  return new DeploymentApiError(`Request timed out after ${timeoutMs}ms`, 0, null, {
    code: 'TIMEOUT',
    requestId,
    retryable: true,
  });
}

function delay(ms: number, signal?: AbortSignal, requestId?: string): Promise<void> {
  if (ms <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(requestId));
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      reject(createAbortError(requestId));
    }

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeBackoff(attempt: number, baseDelayMs: number): number {
  const exponential = baseDelayMs * 2 ** attempt;
  const jitter = Math.random() * baseDelayMs * 0.25;
  return Math.min(MAX_RETRY_DELAY_MS, Math.round(exponential + jitter));
}

function assertValidPayload<T>(body: unknown, requestId?: string): T {
  if (body === null || body === undefined) {
    throw new DeploymentApiError('Empty response from server', 0, null, {
      code: 'EMPTY_RESPONSE',
      requestId,
      retryable: true,
    });
  }

  if (typeof body !== 'object') {
    throw new DeploymentApiError('Malformed response from server', 0, null, {
      code: 'MALFORMED_RESPONSE',
      requestId,
      retryable: false,
    });
  }

  return body as T;
}

async function requestJsonOnce<T>(
  path: string,
  init: RequestInit | undefined,
  options: Required<Pick<DeploymentRequestOptions, 'timeoutMs'>> &
    Pick<DeploymentRequestOptions, 'signal' | 'requestId'>,
): Promise<T> {
  const { timeoutMs, signal, requestId } = options;

  if (signal?.aborted) {
    throw createAbortError(requestId);
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(path, {
      ...init,
      signal: controller.signal,
      headers: {
        ...(init?.headers ?? {}),
        Accept: 'application/json',
        ...(requestId ? { 'X-Request-Id': requestId } : {}),
      },
    });

    const body = await readBody(response);

    if (!response.ok) {
      const code: DeploymentApiErrorCode =
        response.status === 401 || response.status === 403 ? 'DENIED' : 'HTTP_ERROR';
      throw new DeploymentApiError(
        normalizeErrorMessage(body, `Request failed with status ${response.status}`),
        response.status,
        body,
        {
          code,
          requestId,
          retryable: isRetryableStatus(response.status),
        },
      );
    }

    return assertValidPayload<T>(body, requestId);
  } catch (error) {
    if (error instanceof DeploymentApiError) {
      throw error;
    }

    if (timedOut) {
      throw createTimeoutError(timeoutMs, requestId);
    }

    if (signal?.aborted || isAbortError(error)) {
      throw createAbortError(requestId);
    }

    throw new DeploymentApiError('Network request failed', 0, null, {
      code: 'NETWORK',
      requestId,
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

async function requestJson<T>(path: string, init?: RequestInit, options: DeploymentRequestOptions = {}): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await requestJsonOnce<T>(path, init, {
        timeoutMs,
        signal: options.signal,
        requestId: options.requestId,
      });
    } catch (error) {
      lastError = error;

      const retryable = error instanceof DeploymentApiError && error.retryable;
      if (!retryable || attempt >= maxRetries) {
        throw error;
      }

      await delay(computeBackoff(attempt, retryDelayMs), options.signal, options.requestId);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new DeploymentApiError('Request failed', 0, null, { requestId: options.requestId });
}

export function buildDeploymentLogsQuery(query: DeploymentLogsQuery = {}): string {
  const params = new URLSearchParams();

  if (query.page !== undefined) {
    params.set('page', String(Math.max(1, Math.floor(query.page))));
  }

  if (query.limit !== undefined) {
    params.set('limit', String(Math.min(200, Math.max(1, Math.floor(query.limit)))));
  }

  if (query.order) {
    params.set('order', query.order);
  }

  if (query.since) {
    params.set('since', query.since);
  }

  if (query.level) {
    params.set('level', query.level);
  }

  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

export async function fetchDeploymentDetail(
  deploymentId: string,
  options?: DeploymentRequestOptions,
): Promise<DeploymentDetail> {
  return requestJson<DeploymentDetail>(`/api/deployments/${deploymentId}`, undefined, options);
}

export async function fetchDeploymentStatus(
  deploymentId: string,
  options?: DeploymentRequestOptions,
): Promise<DeploymentStatusSnapshot> {
  return requestJson<DeploymentStatusSnapshot>(
    `/api/deployments/${deploymentId}/status`,
    undefined,
    options,
  );
}

export async function fetchDeploymentLogs(
  deploymentId: string,
  query: DeploymentLogsQuery = {},
  options?: DeploymentRequestOptions,
): Promise<DeploymentLogsResponse> {
  const suffix = buildDeploymentLogsQuery(query);
  return requestJson<DeploymentLogsResponse>(
    `/api/deployments/${deploymentId}/logs${suffix}`,
    undefined,
    options,
  );
}

/**
 * Integration point for update/redeploy API.
 * The backend endpoint may not be present yet in all environments.
 */
export async function redeployDeployment(
  deploymentId: string,
  options?: DeploymentRequestOptions,
): Promise<DeploymentActionResponse> {
  return requestJson<DeploymentActionResponse>(
    `/api/deployments/${deploymentId}/redeploy`,
    { method: 'POST' },
    { maxRetries: 0, ...options },
  );
}

export async function deleteDeployment(
  deploymentId: string,
  options?: DeploymentRequestOptions,
): Promise<DeploymentActionResponse> {
  return requestJson<DeploymentActionResponse>(
    `/api/deployments/${deploymentId}`,
    { method: 'DELETE' },
    { maxRetries: 0, ...options },
  );
}

/**
 * Integration point for update-related metadata.
 * Uses the draft endpoint until a dedicated updates feed is available.
 */
export async function fetchDeploymentUpdateContext(
  deploymentId: string,
  options?: DeploymentRequestOptions,
): Promise<unknown> {
  return requestJson<unknown>(`/api/drafts/deployment/${deploymentId}`, undefined, options);
}

/**
 * Tracks the most recent polling request identity so out-of-order or stale
 * responses can be discarded before they are applied to UI state.
 */
export class DeploymentPollingGuard {
  private latestRequestId: string | null = null;
  private sequence = 0;

  /** Issues a new request identity and marks any prior one as stale. */
  nextRequestId(): string {
    this.sequence += 1;
    this.latestRequestId = `poll-${this.sequence}`;
    return this.latestRequestId;
  }

  /** Returns true when the given request identity is still the latest. */
  isCurrent(requestId: string | undefined): boolean {
    return requestId !== undefined && requestId === this.latestRequestId;
  }

  /** Invalidates all in-flight request identities. */
  invalidate(): void {
    this.latestRequestId = null;
  }
}
