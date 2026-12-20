/**
 * Encrypted Audit Log Service
 *
 * Records all mutations to sensitive user configuration (tokens, billing,
 * domains) with tamper-evident, AES-256-GCM–encrypted payloads.
 *
 * Design:
 *   - Payloads are encrypted at rest using the same field-encryption approach
 *     as other sensitive columns (see lib/crypto/field-encryption.ts).
 *   - Each log entry captures: actor (userId), action, resourceType,
 *     resourceId, timestamp, and an encrypted before/after diff.
 *   - Logs are append-only; no update or delete paths are exposed.
 *   - Sensitive values (tokens, card numbers) must NEVER appear in plaintext
 *     before/after state — callers must redact them.
 *
 * Reference: docs/field-encryption.md
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { encrypt } from '@/lib/crypto/field-encryption';

// ── Redaction ─────────────────────────────────────────────────────────────────

/** Maximum nesting depth traversed when redacting snapshots. */
const MAX_REDACT_DEPTH = 8;

/** Placeholder written in place of redacted values. */
const REDACTED = '***';

/**
 * Keys whose values must never be persisted in plaintext, matched
 * case-insensitively against the full key name or any underscore/dash/camel
 * separated segment.
 */
const SENSITIVE_KEY_SEGMENTS = new Set([
    'token',
    'tokens',
    'secret',
    'secrets',
    'password',
    'passwd',
    'pwd',
    'apikey',
    'authorization',
    'cookie',
    'credential',
    'credentials',
    'privatekey',
    'accesskey',
    'sessionid',
    'ssn',
    'cardnumber',
    'cvv',
    'cvc',
    'iban',
    'accountnumber',
    'routingnumber',
    'email',
    'phone',
    'phonenumber',
    'address',
    'postalcode',
    'zipcode',
    'dateofbirth',
    'dob',
]);

/** Keys that are safe even though they contain a sensitive-looking segment. */
const SAFE_KEY_NAMES = new Set([
    'tokenid',
    'tokenname',
    'tokenprefix',
    'tokenlastused',
    'tokencreatedat',
    'tokenexpiresat',
    'emailverified',
    'emailverifiedat',
    'phonenumberverified',
]);

/** Value patterns that look like PII or credentials regardless of key name. */
const SENSITIVE_VALUE_PATTERNS: RegExp[] = [
    // Email addresses
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    // Payment card numbers (13–19 digits, optionally separated)
    /\b(?:\d[ -]*?){13,19}\b/,
    // US SSN
    /\b\d{3}-\d{2}-\d{4}\b/,
    // Bearer / basic auth headers
    /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
    // Common provider token prefixes
    /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|sk|pk|rk|xox[baprs])_[A-Za-z0-9_-]{8,}\b/,
];

function normalizeKeySegments(key: string): string[] {
    return key
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

function isSensitiveKey(key: string): boolean {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (SAFE_KEY_NAMES.has(normalized)) return false;
    return normalizeKeySegments(key).some((segment) => SENSITIVE_KEY_SEGMENTS.has(segment));
}

function isSensitiveValue(value: string): boolean {
    return SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function redactValue(
    value: unknown,
    depth: number,
    seen: WeakSet<object>,
): unknown {
    if (value === null || value === undefined) return value;

    if (typeof value === 'string') {
        return isSensitiveValue(value) ? REDACTED : value;
    }

    if (typeof value !== 'object') return value;

    if (depth >= MAX_REDACT_DEPTH) return REDACTED;

    if (seen.has(value as object)) return '[Circular]';
    seen.add(value as object);

    try {
        if (Array.isArray(value)) {
            return value.map((item) => redactValue(item, depth + 1, seen));
        }

        if (value instanceof Date) {
            return value.toISOString();
        }

        const result: Record<string, unknown> = {};
        for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
            if (isSensitiveKey(key)) {
                result[key] = REDACTED;
                continue;
            }
            result[key] = redactValue(nested, depth + 1, seen);
        }
        return result;
    } finally {
        seen.delete(value as object);
    }
}

/**
 * Recursively redacts sensitive keys and PII from a snapshot before it is
 * encrypted. Non-object inputs (including malformed values) are normalized to
 * `null` so the stored payload shape stays deterministic.
 */
export function redactSnapshot(snapshot: unknown): Record<string, unknown> | null {
    if (snapshot === null || snapshot === undefined) return null;
    if (typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;

    const redacted = redactValue(snapshot, 0, new WeakSet<object>());
    if (redacted === null || typeof redacted !== 'object' || Array.isArray(redacted)) {
        return null;
    }
    return redacted as Record<string, unknown>;
}
=======

// ── Types ─────────────────────────────────────────────────────────────────────

export type AuditAction =
    | 'TOKEN_CREATED'
    | 'TOKEN_ROTATED'
    | 'TOKEN_REVOKED'
    | 'TOKEN_DISCONNECTED'
    | 'BILLING_PLAN_CHANGED'
    | 'BILLING_PAYMENT_METHOD_UPDATED'
    | 'DOMAIN_ADDED'
    | 'DOMAIN_REMOVED'
    | 'DOMAIN_VERIFIED'
    | 'PROFILE_SENSITIVE_UPDATED';

export type AuditResourceType = 'github_token' | 'billing' | 'domain' | 'profile';

export interface AuditLogEntry {
    /** ID of the user performing the action. */
    actorId: string;
    action: AuditAction;
    resourceType: AuditResourceType;
    /** ID of the affected resource (e.g. deploymentId, domainId). */
    resourceId: string;
    /**
     * Before-state snapshot. Must NOT contain raw secret values —
     * redact tokens to e.g. "***" before passing.
     */
    before?: Record<string, unknown>;
    /**
     * After-state snapshot. Must NOT contain raw secret values.
     */
    after?: Record<string, unknown>;
    /** Optional correlation / trace ID for cross-service correlation. */
    correlationId?: string;
}

interface StoredAuditRow {
    actor_id: string;
    action: string;
    resource_type: string;
    resource_id: string;
    /** AES-256-GCM encrypted JSON of { before, after, correlationId }. */
    encrypted_payload: string;
    created_at: string;
}

// ── Service ──────────────────────────────────────────────────────────────────

export class AuditLogService {
    constructor(private readonly _supabase: SupabaseClient) {}

    /**
     * Appends an encrypted audit log entry for a sensitive config mutation.
     *
     * The before/after diff is encrypted at rest; the actor, action,
     * resource type and resource ID are stored as searchable plaintext columns.
     *
     * Never call this with unredacted tokens or payment card numbers.
     */
    async log(entry: AuditLogEntry): Promise<void> {
        const payload = {
            before: redactSnapshot(entry.before),
            after: redactSnapshot(entry.after),
            correlationId: entry.correlationId ?? null,
        };

        let encryptedPayload: string;
        try {
            encryptedPayload = encrypt(JSON.stringify(payload));
        } catch {
            // Never surface encryption/serialization details to the caller.
            console.error('[audit-log] Failed to encrypt audit payload', {
                action: entry.action,
                actorId: entry.actorId,
            });
            return;
        }

        const row: StoredAuditRow = {
            actor_id: entry.actorId,
            action: entry.action,
            resource_type: entry.resourceType,
            resource_id: entry.resourceId,
            encrypted_payload: encryptedPayload,
            created_at: new Date().toISOString(),
        };

        const { error } = await this._supabase
            .from('audit_logs')
            .insert(row);

        if (error) {
            // Log to server console but never surface details to the caller.
            console.error('[audit-log] Failed to persist audit entry', {
                action: entry.action,
                actorId: entry.actorId,
                error: error.message,
            });
        }
    }
}

/** Factory that creates an AuditLogService bound to the given Supabase client. */
export function createAuditLogService(supabase: SupabaseClient): AuditLogService {
    return new AuditLogService(supabase);
}
