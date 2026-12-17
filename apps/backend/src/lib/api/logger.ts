/**
 * Structured error logger with correlation ID support.
 *
 * Correlation IDs flow through the request lifecycle so that a single
 * user-facing error can be traced across service calls, deployment logs,
 * and external API calls.
 *
 * Usage:
 *   const log = createLogger({ correlationId, userId, deploymentId });
 *   log.error('GitHub push failed', err, { stage: 'pushing_code' });
 *
 * In API routes, prefer `withLogging` which generates the correlation ID
 * automatically and attaches it to the response as `X-Correlation-Id`.
 */

import { NextRequest, NextResponse } from 'next/server';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface LogContext {
    correlationId: string;
    userId?: string;
    deploymentId?: string;
    /** Any additional key/value pairs to include in every log entry. */
    [key: string]: unknown;
}

export interface LogEntry {
    level: 'info' | 'warn' | 'error' | 'audit';
    message: string;
    correlationId: string;
    timestamp: string;
    /** Serialised error stack, present only on error-level entries. */
    stack?: string;
    /** Caller-supplied metadata merged with the base context. */
    metadata: Record<string, unknown>;
}

export interface AuditLogEntry {
    level: 'audit';
    userId: string;
    action: string;
    resourceId: string;
    resourceType: string;
    timestamp: string;
    correlationId: string;
    ipAddress?: string;
    metadata: Record<string, unknown>;
}

export interface Logger {
    info(message: string, metadata?: Record<string, unknown>): void;
    warn(message: string, metadata?: Record<string, unknown>): void;
    error(message: string, err?: unknown, metadata?: Record<string, unknown>): void;
    audit(params: {
        userId: string;
        action: string;
        resourceId: string;
        resourceType: string;
        ipAddress?: string;
        metadata?: Record<string, unknown>;
    }): void;
}

// ── Correlation ID ────────────────────────────────────────────────────────────

export const CORRELATION_ID_HEADER = 'X-Correlation-Id';

/**
 * Returns the correlation ID from an incoming request header, or generates a
 * new one if the header is absent or malformed.
 */
export function resolveCorrelationId(req: NextRequest): string {
    const fromHeader = req.headers.get(CORRELATION_ID_HEADER);
    if (fromHeader && /^[\w\-]{8,128}$/.test(fromHeader)) {
        return fromHeader;
    }
    return crypto.randomUUID();
}

/**
 * Extracts the client IP address from the request.
 * Checks X-Forwarded-For (from proxies/CDN) first, then falls back to X-Real-IP.
 */
export function resolveIpAddress(req: NextRequest): string {
    const forwarded = req.headers.get('x-forwarded-for');
    if (forwarded) {
        // X-Forwarded-For can contain multiple IPs, take the first one
        return forwarded.split(',')[0].trim();
    }
    const realIp = req.headers.get('x-real-ip');
    if (realIp) {
        return realIp;
    }
    return 'unknown';
}

// ── Logger factory ────────────────────────────────────────────────────────────

/**
 * Creates a logger bound to a fixed context (correlation ID, user, etc.).
 * All entries are written to `console` as JSON so they are captured by
 * Vercel's log drain and any structured logging aggregator.
 * 
 * Audit log entries are written to a separate sink (console.log with 'audit' level)
 * for compliance tracking and SOC2 CC7 requirements.
 */
export function createLogger(ctx: LogContext): Logger {
    function write(entry: LogEntry | AuditLogEntry): void {
        const line = JSON.stringify(entry);
        if (entry.level === 'error') {
            console.error(line);
        } else if (entry.level === 'warn') {
            console.warn(line);
        } else if (entry.level === 'audit') {
            // Audit logs go to stdout with a distinct level for filtering
            console.log(line);
        } else {
            console.log(line);
        }
    }

    function buildEntry(
        level: LogEntry['level'],
        message: string,
        err?: unknown,
        extra?: Record<string, unknown>,
    ): LogEntry {
        const { correlationId, ...ctxRest } = ctx;
        const mergedMetadata = redact({ ...ctxRest, ...extra });
        const entry: LogEntry = {
            level,
            message,
            correlationId,
            timestamp: new Date().toISOString(),
            metadata:
                mergedMetadata && typeof mergedMetadata === 'object' && !Array.isArray(mergedMetadata)
                    ? (mergedMetadata as Record<string, unknown>)
                    : {},
        };
        if (err instanceof Error && err.stack) {
            entry.stack = err.stack;
        }
        return entry;
    }

    function buildAuditEntry(params: {
        userId: string;
        action: string;
        resourceId: string;
        resourceType: string;
        ipAddress?: string;
        metadata?: Record<string, unknown>;
    }): AuditLogEntry {
        const { correlationId } = ctx;
        const redactedMetadata = redact(params.metadata || {});
        return {
            level: 'audit',
            userId: params.userId,
            action: params.action,
            resourceId: params.resourceId,
            resourceType: params.resourceType,
            timestamp: new Date().toISOString(),
            correlationId,
            ipAddress: params.ipAddress,
            metadata:
                redactedMetadata &&
                typeof redactedMetadata === 'object' &&
                !Array.isArray(redactedMetadata)
                    ? (redactedMetadata as Record<string, unknown>)
                    : {},
        };
    }

    return {
        info(message, metadata) {
            write(buildEntry('info', message, undefined, metadata));
        },
        warn(message, metadata) {
            write(buildEntry('warn', message, undefined, metadata));
        },
        error(message, err, metadata) {
            write(buildEntry('error', message, err, metadata));
        },
        audit(params) {
            write(buildAuditEntry(params));
        },
    };
}

// ── Redaction ────────────────────────────────────────────────────────────────

const SENSITIVE_KEYS = new Set([
    'password',
    'token',
    'secret',
    'authorization',
    'cookie',
    'key',
    'stripe_secret',
    'access_token',
    'refresh_token',
    'seed',
    'private_key',
    'secret_key',
    'mnemonic',
    'privatekey',
    'secretkey',
    'phrase',
    'api_key',
    'apikey',
    'x-api-key',
]);

const MAX_REDACT_DEPTH = 10;
const REDACTED = '[REDACTED]';
const TRUNCATED = '[TRUNCATED]';

function isSensitiveKey(key: string): boolean {
    return SENSITIVE_KEYS.has(key.toLowerCase());
}

/**
 * Recursively redacts sensitive keys from an object or array.
 * Returns a new object/array, leaving the original untouched.
 *
 * - Handles nested objects and arrays at any depth (up to MAX_REDACT_DEPTH).
 * - Protects against circular references via a visited set.
 * - Safely handles Maps, Sets, and non-serializable values.
 */
export function redact(obj: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
    if (obj === null || obj === undefined) {
        return obj;
    }

    if (typeof obj !== 'object') {
        // Primitives (including functions/symbols) are returned as-is.
        return obj;
    }

    if (depth > MAX_REDACT_DEPTH) {
        return TRUNCATED;
    }

    if (seen.has(obj)) {
        return '[Circular]';
    }
    seen.add(obj);

    if (Array.isArray(obj)) {
        return obj.map((item) => redact(item, depth + 1, seen));
    }

    if (obj instanceof Map) {
        const mapResult: Record<string, unknown> = {};
        for (const [key, value] of obj.entries()) {
            const keyStr = String(key);
            mapResult[keyStr] = isSensitiveKey(keyStr)
                ? REDACTED
                : redact(value, depth + 1, seen);
        }
        return mapResult;
    }

    if (obj instanceof Set) {
        return Array.from(obj.values()).map((item) => redact(item, depth + 1, seen));
    }

    if (obj instanceof Date) {
        return obj.toISOString();
    }

    if (obj instanceof Error) {
        return {
            name: obj.name,
            message: obj.message,
            ...(obj.stack ? { stack: obj.stack } : {}),
        };
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
        if (isSensitiveKey(key)) {
            result[key] = REDACTED;
        } else if (value !== null && typeof value === 'object') {
            result[key] = redact(value, depth + 1, seen);
        } else if (typeof value === 'function' || typeof value === 'symbol') {
            result[key] = String(value);
        } else {
            result[key] = value;
        }
    }
    return result;
}

// ── Route middleware ──────────────────────────────────────────────────────────

type RouteHandler<TParams = {}> = (
    req: NextRequest,
    ctx: { params: TParams; correlationId: string; log: Logger }
) => Promise<NextResponse>;

/**
 * Wraps a route handler with automatic correlation ID resolution and a
 * pre-configured logger. Automatically logs incoming requests and outgoing
 * responses, ensuring sensitive data is redacted.
 */
export function withLogging<TParams = {}>(handler: RouteHandler<TParams>) {
    return async (req: NextRequest, { params }: { params: TParams }): Promise<NextResponse> => {
        const correlationId = resolveCorrelationId(req);
        const log = createLogger({ correlationId });
        const start = Date.now();

        const method = req.method;
        const url = req.nextUrl.pathname;

        // Capture request details for logging
        const logRequest = async () => {
            const headers = Object.fromEntries(req.headers.entries());
            let body: any = undefined;

            if (req.headers.get('content-type')?.includes('application/json')) {
                try {
                    // Clone request to avoid consuming the body stream
                    const cloned = req.clone();
                    body = await cloned.json();
                } catch {
                    // Body might be empty or invalid JSON
                }
            }

            log.info(`API Request: ${method} ${url}`, {
                method,
                url,
                headers: redact(headers),
                body: redact(body),
            });
        };

        // Fire-and-forget logging to avoid blocking the main request path
        logRequest().catch((err) => log.error('Logging failed', err));

        try {
            const response = await handler(req, { params, correlationId, log });
            const duration = Date.now() - start;

            response.headers.set(CORRELATION_ID_HEADER, correlationId);

            log.info(`API Response: ${method} ${url} ${response.status}`, {
                method,
                url,
                status: response.status,
                durationMs: duration,
            });

            return response;
        } catch (err: unknown) {
            const duration = Date.now() - start;
            log.error('Unhandled route error', err, {
                method,
                url,
                durationMs: duration,
                error: redact(err),
            });

            const response = NextResponse.json(
                { error: 'Internal server error', correlationId },
                { status: 500 }
            );
            response.headers.set(CORRELATION_ID_HEADER, correlationId);
            return response;
        }
    };
}
