import { CustomizationConfig } from './customization';

export type DeploymentStatusType =
    | 'pending'
    | 'generating'
    | 'validating'
    | 'signing'
    | 'creating_repo'
    | 'pushing_code'
    | 'deploying'
    | 'completed'
    | 'failed';

export interface Deployment {
    id: string;
    userId: string;
    templateId: string;
    name: string;
    customizationConfig: CustomizationConfig;
    repositoryUrl?: string;
    vercelProjectId?: string;
    vercelDeploymentId?: string;
    deploymentUrl?: string;
    customDomain?: string;
    status: DeploymentStatusType;
    errorMessage?: string;
    createdAt: Date;
    updatedAt: Date;
    deployedAt?: Date;
}

/**
 * Progress-oriented view of a persisted DeploymentStatusType.
 * Stage names must mirror DeploymentStatusType (no extra persisted states).
 */
export type DeploymentStatus =
    | { stage: 'pending'; progress: number }
    | { stage: 'generating'; progress: number }
    | { stage: 'creating_repo'; progress: number }
    | { stage: 'pushing_code'; progress: number }
    | { stage: 'deploying'; progress: number }
    | { stage: 'completed'; url: string }
    | { stage: 'failed'; error: string };

export interface DeploymentLog {
    id: string;
    deploymentId: string;
    stage: string;
    message: string;
    level: 'info' | 'warn' | 'error';
    metadata?: Record<string, unknown>;
    createdAt: Date;
}

export interface DeploymentRequest {
    userId: string;
    templateId: string;
    customization: CustomizationConfig;
    repositoryName: string;
}

export interface DeploymentResult {
    deploymentId: string;
    repositoryUrl: string;
    vercelUrl: string;
    status: DeploymentStatus;
}

export interface GeneratedFile {
    path: string;
    content: string;
    type: 'code' | 'config' | 'asset';
}

export interface GenerationError {
    file: string;
    line?: number;
    message: string;
    severity: 'error' | 'warning';
}

export interface GenerationResult {
    success: boolean;
    generatedFiles: GeneratedFile[];
    errors: GenerationError[];
}

// ── GitHub repository creation ────────────────────────────────────────────────

export interface CreateRepoRequest {
    /** Desired repository name (will be sanitized before use). */
    name: string;
    description?: string;
    homepage?: string;
    topics?: string[];
    private: boolean;
    userId: string;
}

export interface Repository {
    /** GitHub repository numeric ID. */
    id: number;
    /** HTML URL — e.g. https://github.com/owner/repo */
    url: string;
    /** HTTPS clone URL — needed for subsequent git push steps. */
    cloneUrl: string;
    /** SSH clone URL. */
    sshUrl: string;
    /** "owner/repo" slug. */
    fullName: string;
    defaultBranch: string;
    private: boolean;
}

/**
 * GitHub service error codes.
 * Maps to ErrorCode as follows:
 * - COLLISION → GITHUB_COLLISION
 * - AUTH_FAILED → GITHUB_AUTH_FAILED
 * - RATE_LIMITED → GITHUB_RATE_LIMITED
 * - NETWORK_ERROR → GITHUB_NETWORK_ERROR
 * - UNKNOWN → GITHUB_UNKNOWN
 */
export type GitHubErrorCode =
    | 'COLLISION'
    | 'AUTH_FAILED'
    | 'RATE_LIMITED'
    | 'NETWORK_ERROR'
    | 'UNKNOWN';

export interface GitHubServiceError {
    code: GitHubErrorCode;
    message: string;
    /** Milliseconds to wait before retrying (populated for RATE_LIMITED). */
    retryAfterMs?: number;
}

export interface GenerationRequest {
    templateId: string;
    customization: CustomizationConfig;
    outputPath: string;
}

// ── Deployment Logs API ───────────────────────────────────────────────────────

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogsQueryParams {
    page: number;
    limit: number;
    order: 'asc' | 'desc';
    since?: string;
    level?: LogLevel;
    stage?: string;
}

export interface DeploymentLogResponse {
    id: string;
    deploymentId: string;
    /** ISO 8601 string mapped from created_at */
    timestamp: string;
    level: LogLevel;
    message: string;
}

export interface PaginatedLogsResponse {
    data: DeploymentLogResponse[];
    pagination: {
        page: number;
        limit: number;
        total: number;
        hasNextPage: boolean;
    };
}

// ── Deployment status / polling error handling ────────────────────────────────

/**
 * Normalized error codes surfaced by deployment status and detail polling
 * endpoints. Used by the dashboard and detail views to render consistent,
 * deterministic error states without leaking provider payloads.
 */
export type DeploymentStatusErrorCode =
    | 'NOT_FOUND'
    | 'DENIED'
    | 'TIMEOUT'
    | 'RATE_LIMITED'
    | 'MALFORMED_RESPONSE'
    | 'NETWORK_ERROR'
    | 'UNKNOWN';

export interface DeploymentStatusError {
    code: DeploymentStatusErrorCode;
    /** Safe, user-facing message (never contains secrets or provider payloads). */
    message: string;
    /** Milliseconds to wait before retrying (populated for RATE_LIMITED/TIMEOUT). */
    retryAfterMs?: number;
    /** Whether the caller may safely retry the request. */
    retryable: boolean;
}

/**
 * Normalized result returned by deployment status and detail polling helpers.
 * Discriminated on `ok` so callers must handle both success and error states.
 */
export type DeploymentStatusResult<T = Deployment> =
    | { ok: true; data: T }
    | { ok: false; error: DeploymentStatusError };
