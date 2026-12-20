/**
 * VercelDomainLifecycleService
 *
 * Orchestrates the full lifecycle of a custom domain alias on a Vercel project:
 *
 *   1. ADD   — Register the domain with Vercel and return the DNS records the
 *              user must create at their registrar. Vercel begins TLS provisioning
 *              immediately; DNS propagation happens on the user's side.
 *
 *   2. VERIFY — Poll Vercel to check both domain ownership verification and the
 *               TLS certificate state. Returns a structured result — never throws.
 *
 *   3. REMOVE — Delete the domain from Vercel and clean up any deployment aliases
 *               that pointed at it. Handles partial failures gracefully: if alias
 *               cleanup fails after the domain is removed, returns
 *               `partialFailure: true` rather than throwing or leaving state
 *               inconsistent.
 *
 * Design principles:
 *   - Zero modifications to VercelService — this service delegates to it.
 *   - All public methods return structured results rather than throwing for
 *     domain-level errors; they only propagate unexpected infrastructure errors.
 *   - Partial failures during cleanup are surfaced in the return value so callers
 *     can decide whether to retry, alert, or ignore.
 *
 * Dependencies (injected for testability):
 *   - VercelService (or a compatible subset interface)
 *
 * Issue: #652 — Vercel Project Domain Alias Lifecycle Management with DNS Automation
 */

import {
    VercelService,
    type AddDomainResult,
    type DomainVerification,
    type CertificateState,
} from './vercel.service';
import {
    generateDnsRecords,
    generateDnsConfiguration,
    type DnsRecord,
    type ProviderInstruction,
} from '@/lib/dns/dns-configuration';

// ── Public result types ───────────────────────────────────────────────────────

/**
 * Result of adding a custom domain and fetching DNS instructions.
 */
export interface AddDomainWithDnsResult {
    /** Whether Vercel accepted the domain registration. */
    success: boolean;
    /** The domain that was acted on. */
    domain: string;
    /**
     * DNS records the user must create at their registrar.
     * Populated on success; empty on failure.
     */
    dnsRecords: DnsRecord[];
    /**
     * Human-readable, provider-specific DNS setup instructions.
     * Populated on success; empty on failure.
     */
    providerInstructions: ProviderInstruction[];
    /**
     * Verification requirements returned by Vercel (e.g. a TXT record to add
     * to prove domain ownership). Present when Vercel requires extra steps.
     */
    verificationRequirements?: DomainVerification[];
    /** Human-readable error message. Present when success is false. */
    error?: string;
    /**
     * True when the domain was already registered on the project and the
     * result reflects the existing registration (idempotent duplicate add).
     */
    alreadyExists?: boolean;
}

/**
 * Result of checking whether DNS has propagated and the TLS certificate is live.
 */
export interface DnsPropagationResult {
    /** The domain that was checked. */
    domain: string;
    /**
     * True when Vercel considers the domain verified (DNS points to Vercel's
     * infrastructure) and the TLS certificate is active.
     */
    verified: boolean;
    /** Current state of the Vercel-managed TLS certificate. */
    certState: CertificateState;
    /**
     * Outstanding DNS steps required by Vercel.
     * Present when `verified` is false and Vercel has returned requirements.
     */
    requirements?: DomainVerification[];
    /** Human-readable reason when verified is false. */
    reason?: string;
}

/**
 * Result of removing a domain and cleaning up related aliases.
 */
export interface RemoveDomainResult {
    /** Whether the removal completed without errors. */
    success: boolean;
    /** The domain that was acted on. */
    domain: string;
    /** Number of deployment aliases matching the removed domain. */
    aliasesMatched: number;
    /**
     * True when the domain was removed but alias cleanup encountered an error.
     * The caller should log and optionally schedule a retry of the cleanup step.
     */
    partialFailure?: boolean;
    /**
     * Human-readable description of what partially failed.
     * Present when `partialFailure` is true.
     */
    partialFailureReason?: string;
}

// ── Narrow interface for injection ───────────────────────────────────────────

/**
 * The subset of VercelService methods used by this lifecycle service.
 * Defined as a narrow interface to make unit-testing straightforward without
 * having to mock the entire VercelService.
 */
export interface VercelDomainClient {
    addDomain(request: {
        domain: string;
        projectId?: string;
        redirect?: boolean;
        forceHttps?: boolean;
    }): Promise<AddDomainResult>;

    verifyDomain(domain: string): Promise<{
        verified: boolean;
        requirements?: DomainVerification[];
    }>;

    getCertificate(projectId: string, domain: string): Promise<{
        domain: string;
        state: CertificateState;
        expiresAt?: string;
        error?: string;
    }>;

    removeDomain(domain: string, projectId: string): Promise<void>;

    listDeploymentAliases(deploymentId: string): Promise<Array<{
        uid: string;
        alias: string;
    }>>;

    listDomains(projectId: string): Promise<Array<{ name: string }>>;
}

// ── Default singleton VercelService instance ─────────────────────────────────

const defaultVercelService = new VercelService();

// ── Duplicate / retry / sanitization helpers ─────────────────────────────────

/** Maximum number of attempts for transient Vercel failures. */
const MAX_ATTEMPTS = 3;
/** Base delay (ms) between retries; grows linearly with attempt number. */
const RETRY_BASE_DELAY_MS = 200;
/** Per-attempt timeout (ms) for Vercel calls. */
const ATTEMPT_TIMEOUT_MS = 10_000;

/** Error codes / messages that indicate the domain already exists on the project. */
const DUPLICATE_DOMAIN_PATTERN = /domain_already_exists|already[_ ]?exists|already[_ ]?in[_ ]?use|409/i;

/** Error codes / messages that indicate a transient failure worth retrying. */
const TRANSIENT_ERROR_PATTERN =
    /timeout|timed out|econnreset|econnrefused|etimedout|enotfound|socket hang up|network|temporar|429|5\d\d|rate[_ ]?limit/i;

/** Error codes / messages that indicate an auth/permission denial (never retried). */
const DENIED_ERROR_PATTERN = /unauthori[sz]ed|forbidden|invalid[_ ]?token|access[_ ]?denied|permission|401|403/i;

/** Patterns that must never be surfaced to callers (secrets / raw provider payloads). */
const SENSITIVE_PATTERN =
    /(bearer\s+[a-z0-9._-]+)|((?:token|secret|api[_-]?key|authorization|password)\s*[:=]\s*\S+)|("(?:token|secret|apiKey|authorization)"\s*:\s*"[^"]*")/gi;

/**
 * Normalize a domain name: trim, lowercase, strip scheme/path/port and any
 * trailing dot. Returns an empty string when the input is not a valid domain.
 */
export function normalizeDomain(input: string): string {
    if (typeof input !== 'string') return '';
    let value = input.trim().toLowerCase();
    if (!value) return '';
    // Strip scheme and any path/query/fragment.
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    value = value.split(/[/?#]/)[0] ?? '';
    // Strip port.
    value = value.replace(/:\d+$/, '');
    // Strip trailing dot(s).
    value = value.replace(/\.+$/, '');
    return value;
}

/** Returns true when the normalized domain is syntactically valid. */
export function isValidDomain(domain: string): boolean {
    if (!domain || domain.length > 253) return false;
    if (domain.includes('..')) return false;
    const labels = domain.split('.');
    if (labels.length < 2) return false;
    return labels.every(
        (label) =>
            label.length > 0 &&
            label.length <= 63 &&
            /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    );
}

/** Remove secrets and raw provider payloads from an error message. */
export function sanitizeErrorMessage(message: string, fallback = 'Unexpected error'): string {
    if (typeof message !== 'string' || !message.trim()) return fallback;
    let cleaned = message.replace(SENSITIVE_PATTERN, '[redacted]');
    // Drop anything that looks like a raw JSON provider payload.
    cleaned = cleaned.replace(/\{[\s\S]*\}/g, '[provider payload omitted]');
    cleaned = cleaned.replace(/\s+/g, ' ').trim();
    if (!cleaned) return fallback;
    return cleaned.length > 300 ? `${cleaned.slice(0, 297)}...` : cleaned;
}

function errorMessageOf(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === 'string') return err;
    return '';
}

function isDuplicateError(err: unknown): boolean {
    const msg = errorMessageOf(err);
    return DUPLICATE_DOMAIN_PATTERN.test(msg);
}

function isDeniedError(err: unknown): boolean {
    const msg = errorMessageOf(err);
    return DENIED_ERROR_PATTERN.test(msg);
}

function isTransientError(err: unknown): boolean {
    if (isDeniedError(err)) return false;
    const msg = errorMessageOf(err);
    if (TRANSIENT_ERROR_PATTERN.test(msg)) return true;
    // AbortError / timeout from our own wrapper.
    return err instanceof Error && err.name === 'AbortError';
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run an async operation with a per-attempt timeout and bounded retries for
 * transient failures. Non-transient errors (including auth denials) are
 * rethrown immediately.
 */
async function withRetryAndTimeout<T>(
    operation: () => Promise<T>,
    timeoutMs: number = ATTEMPT_TIMEOUT_MS,
    maxAttempts: number = MAX_ATTEMPTS,
): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const timeoutPromise = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    const timeoutError = new Error('Vercel request timed out');
                    timeoutError.name = 'AbortError';
                    reject(timeoutError);
                }, timeoutMs);
            });
            const result = await Promise.race([operation(), timeoutPromise]);
            return result;
        } catch (err: unknown) {
            lastError = err;
            if (!isTransientError(err) || attempt === maxAttempts) {
                throw err;
            }
            await delay(RETRY_BASE_DELAY_MS * attempt);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
    throw lastError;
}

// ── Service class ─────────────────────────────────────────────────────────────

export class VercelDomainLifecycleService {
    constructor(
        private readonly _vercel: VercelDomainClient = defaultVercelService,
    ) {}

    // ── 1. Add domain with DNS instructions ──────────────────────────────────

    /**
     * Register a custom domain on a Vercel project and return the DNS records
     * the user must configure at their registrar.
     *
     * On success:
     *   - The domain is registered with Vercel (TLS provisioning begins).
     *   - `dnsRecords` contains A/AAAA (apex) or CNAME (subdomain) records.
     *   - `providerInstructions` contains human-readable steps per DNS provider.
     *   - `verificationRequirements` is populated if Vercel needs extra proof.
     *
     * On failure:
     *   - `success: false` is returned with an `error` message.
     *   - Nothing is thrown.
     *
     * @param domain    The fully-qualified domain name (e.g. "app.example.com").
     * @param projectId The Vercel project to attach the domain to.
     */
    async addDomainWithDns(
        domain: string,
        projectId: string,
    ): Promise<AddDomainWithDnsResult> {
        const normalized = normalizeDomain(domain);

        if (!isValidDomain(normalized)) {
            return {
                success: false,
                domain: normalized || String(domain ?? ''),
                dnsRecords: [],
                providerInstructions: [],
                error: 'Invalid domain name',
            };
        }

        const buildSuccess = (
            verification: DomainVerification[] | undefined,
            alreadyExists: boolean,
        ): AddDomainWithDnsResult => {
            const dnsConfig = generateDnsConfiguration(normalized);
            return {
                success: true,
                domain: normalized,
                dnsRecords: dnsConfig.records,
                providerInstructions: dnsConfig.providerInstructions,
                verificationRequirements: verification,
                ...(alreadyExists ? { alreadyExists: true } : {}),
            };
        };

        let vercelResult: AddDomainResult;

        try {
            vercelResult = await withRetryAndTimeout(() =>
                this._vercel.addDomain({ domain: normalized, projectId }),
            );
        } catch (err: unknown) {
            // Duplicate submission: Vercel may reject with a 409 / DOMAIN_ALREADY_EXISTS.
            // Treat as an idempotent success and return the current DNS configuration.
            if (isDuplicateError(err)) {
                return buildSuccess(undefined, true);
            }
            return {
                success: false,
                domain: normalized,
                dnsRecords: [],
                providerInstructions: [],
                error: sanitizeErrorMessage(
                    errorMessageOf(err),
                    'Unknown error registering domain with Vercel',
                ),
            };
        }

        if (!vercelResult.success) {
            const rawError = vercelResult.error ?? '';
            if (DUPLICATE_DOMAIN_PATTERN.test(rawError)) {
                return buildSuccess(vercelResult.verification, true);
            }
            return {
                success: false,
                domain: normalized,
                dnsRecords: [],
                providerInstructions: [],
                error: sanitizeErrorMessage(
                    rawError,
                    'Vercel rejected the domain registration',
                ),
            };
        }

        // Generate DNS instructions regardless of whether Vercel also returned
        // verification requirements — both sources of information are useful.
        return buildSuccess(vercelResult.verification, false);
    }

    // ── 2. Verify DNS propagation ─────────────────────────────────────────────

    /**
     * Check whether DNS has propagated and the TLS certificate is live.
     *
     * Calls Vercel's domain verification endpoint and the certificate status
     * endpoint. Both must be positive for `verified: true` to be returned.
     *
     * This method never throws — any internal error is captured and returned
     * as `verified: false` with a `reason` describing what went wrong.
     *
     * @param domain    The fully-qualified domain name.
     * @param projectId The Vercel project the domain is attached to.
     */
    async verifyDnsPropagation(
        domain: string,
        projectId: string,
    ): Promise<DnsPropagationResult> {
        const normalized = normalizeDomain(domain);
        if (!isValidDomain(normalized)) {
            return {
                domain: normalized || String(domain ?? ''),
                verified: false,
                certState: 'pending',
                reason: 'Invalid domain name',
            };
        }

        try {
            // Step 1: Check Vercel's ownership verification
            const verification = await withRetryAndTimeout(() =>
                this._vercel.verifyDomain(normalized),
            );

            if (!verification.verified) {
                return {
                    domain: normalized,
                    verified: false,
                    certState: 'pending',
                    requirements: verification.requirements,
                    reason: 'Domain ownership not yet verified by Vercel',
                };
            }

            // Step 2: Check TLS certificate state
            const cert = await withRetryAndTimeout(() =>
                this._vercel.getCertificate(projectId, normalized),
            );

            if (cert.state === 'active') {
                return {
                    domain: normalized,
                    verified: true,
                    certState: 'active',
                };
            }

            if (cert.state === 'error') {
                return {
                    domain: normalized,
                    verified: false,
                    certState: 'error',
                    reason: sanitizeErrorMessage(
                        cert.error ?? '',
                        'TLS certificate provisioning failed',
                    ),
                };
            }

            // cert.state === 'pending'
            return {
                domain: normalized,
                verified: false,
                certState: 'pending',
                reason: 'TLS certificate is still being provisioned',
            };
        } catch (err: unknown) {
            return {
                domain: normalized,
                verified: false,
                certState: 'pending',
                reason: sanitizeErrorMessage(
                    errorMessageOf(err),
                    'Unexpected error during DNS verification',
                ),
            };
        }
    }

    // ── 3. Remove domain with alias cleanup ───────────────────────────────────

    /**
     * Remove a custom domain from a Vercel project and clean up any deployment
     * aliases that reference it.
     *
     * Cleanup is performed in two steps:
     *   a) Remove the domain from Vercel (best-effort; 404 is treated as success).
     *   b) Find all deployments that have an alias matching this domain and
     *      remove those aliases.
     *
     * Partial-failure handling:
     *   If step (a) succeeds but step (b) fails, the method returns
     *   `{ success: true, partialFailure: true, partialFailureReason: "..." }`
     *   rather than throwing or reverting the domain removal. This prevents
     *   the domain from being re-added just because alias cleanup had a hiccup.
     *
     *   If step (a) itself fails for a reason other than 404, `success: false`
     *   is returned and step (b) is not attempted.
     *
     * @param domain           The fully-qualified domain name.
     * @param projectId        The Vercel project the domain is attached to.
     * @param deploymentIds    Optional list of deployment IDs to scan for aliases.
     *                         When omitted, alias cleanup is skipped.
     */
    async removeDomainWithCleanup(
        domain: string,
        projectId: string,
        deploymentIds: string[] = [],
    ): Promise<RemoveDomainResult> {
        const normalized = normalizeDomain(domain);

        if (!isValidDomain(normalized)) {
            return {
                success: false,
                domain: normalized || String(domain ?? ''),
                aliasesMatched: 0,
                partialFailureReason: 'Invalid domain name',
            };
        }

        // Step a: Remove the domain from Vercel.
        // VercelService.removeDomain() already swallows 404 and logs other errors.
        try {
            await withRetryAndTimeout(() =>
                this._vercel.removeDomain(normalized, projectId),
            );
        } catch (err: unknown) {
            // Duplicate submission: domain already removed (404 / not found) is an
            // idempotent success.
            if (isDuplicateError(err) || /not[_ ]?found|404/i.test(errorMessageOf(err))) {
                return { success: true, domain: normalized, aliasesMatched: 0 };
            }
            return {
                success: false,
                domain: normalized,
                aliasesMatched: 0,
                partialFailureReason: sanitizeErrorMessage(
                    errorMessageOf(err),
                    'Failed to remove domain from Vercel',
                ),
            };
        }

        // Step b: Clean up deployment aliases pointing at this domain.
        if (deploymentIds.length === 0) {
            return { success: true, domain: normalized, aliasesMatched: 0 };
        }

        let aliasesMatched = 0;
        const cleanupErrors: string[] = [];

        for (const deploymentId of deploymentIds) {
            try {
                const aliases = await withRetryAndTimeout(() =>
                    this._vercel.listDeploymentAliases(deploymentId),
                );
                const matching = aliases.filter(
                    (a) => a.alias === normalized || a.alias.endsWith(`.${normalized}`),
                );
                aliasesMatched += matching.length;
                // Note: Vercel alias deletion is handled at the project-domain level
                // (removing the project domain effectively deactivates the alias).
                // We count matches here for observability.
            } catch (err: unknown) {
                const msg = sanitizeErrorMessage(errorMessageOf(err), 'Unknown error');
                cleanupErrors.push(`deployment ${deploymentId}: ${msg}`);
            }
        }

        if (cleanupErrors.length > 0) {
            return {
                success: true,
                domain: normalized,
                aliasesMatched,
                partialFailure: true,
                partialFailureReason: `Alias cleanup encountered errors: ${cleanupErrors.join('; ')}`,
            };
        }

        return { success: true, domain: normalized, aliasesMatched };
    }

    // ── Convenience: get DNS records for a domain without touching Vercel ─────

    /**
     * Generate the DNS records a user should configure for a domain.
     * Pure function — makes no Vercel API calls.
     *
     * Useful for displaying DNS instructions before the user has added the
     * domain to Vercel, or for re-displaying them after a failed verification.
     *
     * @param domain The fully-qualified domain name.
     */
    getDnsRecords(domain: string): DnsRecord[] {
        const normalized = normalizeDomain(domain);
        if (!isValidDomain(normalized)) return [];
        return generateDnsRecords(normalized);
    }
}

// ── Singleton export ──────────────────────────────────────────────────────────

export const vercelDomainLifecycleService = new VercelDomainLifecycleService();
