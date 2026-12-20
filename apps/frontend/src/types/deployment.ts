/**
 * Deployment domain types.
 * All data contracts here must stay consistent with backend API contracts.
 */

export type DeploymentStatus =
  | 'running'
  | 'success'
  | 'failed'
  | 'queued'
  | 'cancelled'
  | 'rolling-back';

export type DeploymentEnvironment = 'production' | 'staging' | 'preview' | 'development';

export type DeploymentTrigger = 'push' | 'manual' | 'schedule' | 'api';

export interface DeploymentCommit {
  sha: string;
  message: string;
  author: string;
  branch: string;
}

export interface DeploymentRegion {
  id: string;
  label: string;
  flag: string;
}

export interface Deployment {
  id: string;
  name: string;
  status: DeploymentStatus;
  environment: DeploymentEnvironment;
  trigger: DeploymentTrigger;
  commit: DeploymentCommit;
  region: DeploymentRegion;
  /** ISO-8601 timestamp */
  createdAt: string;
  /** ISO-8601 timestamp; undefined while still running */
  completedAt?: string;
  /** Duration in seconds */
  durationSeconds?: number;
  /** URL of the deployed instance */
  url?: string;
  /** Build logs URL */
  logsUrl?: string;
}

export interface DeploymentAnalytics {
  totalDeployments: number;
  successRate: number; // 0-100
  avgDurationSeconds: number;
  activeDeployments: number;
  failedLast24h: number;
  deploymentsToday: number;
  /** Trend vs previous period: positive = improved */
  successRateTrend: number;
  avgDurationTrend: number;
}

export type DeploymentFilterStatus = 'all' | DeploymentStatus;
export type DeploymentFilterEnvironment = 'all' | DeploymentEnvironment;

export interface DeploymentFilters {
  status: DeploymentFilterStatus;
  environment: DeploymentFilterEnvironment;
  search: string;
}

/**
 * Backend deployment detail/status route contract.
 * Mirrors apps/backend/src/app/api/deployments/[id] routes.
 */
export type DeploymentDetailStatus =
  | 'pending'
  | 'generating'
  | 'creating_repo'
  | 'pushing_code'
  | 'deploying'
  | 'completed'
  | 'failed';

export interface DeploymentDetail {
  id: string;
  name: string;
  status: DeploymentDetailStatus;
  templateId: string | null;
  vercelProjectId: string | null;
  deploymentUrl: string | null;
  repositoryUrl: string | null;
  customizationConfig: Record<string, unknown> | null;
  errorMessage: string | null;
  timestamps: {
    created: string;
    updated: string;
    deployed: string | null;
  };
}

export interface DeploymentProgressMetadata {
  stage: string;
  percentage: number;
  description: string;
}

export interface DeploymentStatusSnapshot {
  id: string;
  status: DeploymentDetailStatus;
  error: string | null;
  deploymentUrl: string | null;
  timestamps: {
    created: string;
    updated: string;
    deployed: string | null;
  };
  progress: DeploymentProgressMetadata;
}

/**
 * Deterministic, user-safe status states for the deployment dashboard.
 * These cover malformed/empty payloads, denied access, timeouts and retryable
 * failures without surfacing internal provider payloads.
 */
export type DeploymentDashboardStatusState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'malformed'
  | 'denied'
  | 'timeout'
  | 'retryable_error'
  | 'error';

export interface DeploymentDashboardStatusError {
  state: Extract<
    DeploymentDashboardStatusState,
    'malformed' | 'denied' | 'timeout' | 'retryable_error' | 'error'
  >;
  /** Safe, user-facing message. Never contains provider payloads or secrets. */
  message: string;
  /** Whether the caller may safely retry the request. */
  retryable: boolean;
  /** Optional HTTP status code from the failed request. */
  statusCode?: number;
}

export const DEPLOYMENT_DETAIL_STATUSES: readonly DeploymentDetailStatus[] = [
  'pending',
  'generating',
  'creating_repo',
  'pushing_code',
  'deploying',
  'completed',
  'failed',
] as const;

const DEPLOYMENT_DETAIL_STATUS_SET: ReadonlySet<string> = new Set(DEPLOYMENT_DETAIL_STATUSES);

/**
 * Normalizes an unknown status value into a known DeploymentDetailStatus.
 * Returns null for empty, missing or unrecognized values so callers can
 * render a deterministic malformed/empty state instead of crashing.
 */
export function normalizeDeploymentDetailStatus(value: unknown): DeploymentDetailStatus | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  return DEPLOYMENT_DETAIL_STATUS_SET.has(normalized)
    ? (normalized as DeploymentDetailStatus)
    : null;
}

/**
 * Maps a failed status request (HTTP status code and/or error) into a
 * deterministic, user-safe error state. Internal provider payloads are never
 * included in the returned message.
 */
export function resolveDeploymentStatusError(
  input: { statusCode?: number; timedOut?: boolean; error?: unknown } = {}
): DeploymentDashboardStatusError {
  const { statusCode, timedOut } = input;

  if (timedOut || statusCode === 408 || statusCode === 504) {
    return {
      state: 'timeout',
      message: 'The deployment status request timed out. Please try again.',
      retryable: true,
      statusCode,
    };
  }

  if (statusCode === 401 || statusCode === 403) {
    return {
      state: 'denied',
      message: 'You do not have permission to view this deployment status.',
      retryable: false,
      statusCode,
    };
  }

  if (statusCode === 429 || (typeof statusCode === 'number' && statusCode >= 500)) {
    return {
      state: 'retryable_error',
      message: 'The deployment status service is temporarily unavailable. Please try again.',
      retryable: true,
      statusCode,
    };
  }

  if (statusCode === 404) {
    return {
      state: 'empty',
      message: 'No deployment status was found for this deployment.',
      retryable: false,
      statusCode,
    };
  }

  return {
    state: 'error',
    message: 'Unable to load the deployment status. Please try again.',
    retryable: true,
    statusCode,
  };
}

/**
 * Validates an unknown status snapshot payload. Returns the snapshot when it
 * matches the contract, or null when it is malformed/empty.
 */
export function parseDeploymentStatusSnapshot(value: unknown): DeploymentStatusSnapshot | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const status = normalizeDeploymentDetailStatus(candidate.status);
  if (!status || typeof candidate.id !== 'string' || !candidate.id.trim()) {
    return null;
  }
  const timestamps = candidate.timestamps;
  if (!timestamps || typeof timestamps !== 'object') {
    return null;
  }
  const ts = timestamps as Record<string, unknown>;
  if (typeof ts.created !== 'string' || typeof ts.updated !== 'string') {
    return null;
  }
  const progress = candidate.progress;
  if (!progress || typeof progress !== 'object') {
    return null;
  }
  const prog = progress as Record<string, unknown>;
  if (
    typeof prog.stage !== 'string' ||
    typeof prog.percentage !== 'number' ||
    !Number.isFinite(prog.percentage) ||
    typeof prog.description !== 'string'
  ) {
    return null;
  }
  return {
    id: candidate.id,
    status,
    error: typeof candidate.error === 'string' ? candidate.error : null,
    deploymentUrl: typeof candidate.deploymentUrl === 'string' ? candidate.deploymentUrl : null,
    timestamps: {
      created: ts.created,
      updated: ts.updated,
      deployed: typeof ts.deployed === 'string' ? ts.deployed : null,
    },
    progress: {
      stage: prog.stage,
      percentage: Math.min(100, Math.max(0, prog.percentage)),
      description: prog.description,
    },
  };
}

export type DeploymentLogLevel = 'info' | 'warn' | 'error';

export interface DeploymentLogEntry {
  id: string;
  deploymentId: string;
  timestamp: string;
  level: DeploymentLogLevel;
  message: string;
}

export interface DeploymentLogsPagination {
  page: number;
  limit: number;
  total: number;
  hasNextPage: boolean;
}

export interface DeploymentLogsResponse {
  data: DeploymentLogEntry[];
  pagination: DeploymentLogsPagination;
}

export interface DeploymentLogsQuery {
  page?: number;
  limit?: number;
  order?: 'asc' | 'desc';
  since?: string;
  level?: DeploymentLogLevel;
}
