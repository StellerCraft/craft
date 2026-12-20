import * as StellarSdk from 'stellar-sdk';
import { config } from './config';

// Initialize Stellar Server
export const server = new StellarSdk.Server(config.stellar.horizonUrl);

// Network configuration
export const networkPassphrase = config.stellar.networkPassphrase;

// Extract Horizon result codes from Stellar SDK error for structured error handling.
export function getResultCodes(error: unknown): Record<string, unknown> | null {
  if (error && typeof error === 'object' && 'response' in error) {
    const response = (error as Record<string, unknown>).response;
    if (response && typeof response === 'object' && 'data' in response) {
      const data = (response as Record<string, unknown>).data;
      if (data && typeof data === 'object' && 'extras' in data) {
        return ((data as Record<string, unknown>).extras as Record<string, unknown>) || null;
      }
    }
  }
  return null;
}

// Helper to create a Stellar account
export async function loadAccount(publicKey: string) {
    try {
        return await server.loadAccount(publicKey);
    } catch (error) {
        throw new Error(
            `Failed to load account: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        );
    }
}

// Helper to get account balance
export async function getAccountBalance(publicKey: string) {
    try {
        const account = await loadAccount(publicKey);
        return account.balances;
    } catch (error) {
        throw new Error(
            `Failed to get account balance: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        );
    }
}

// Helper to submit transaction
export async function submitTransaction(transaction: StellarSdk.Transaction) {
    try {
        return await server.submitTransaction(transaction);
    } catch (error) {
        throw new Error(
            `Failed to submit transaction: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        );
    }
}

// ---------------------------------------------------------------------------
// Fixed-precision reserve handling
// ---------------------------------------------------------------------------

// Stellar assets use at most 7 decimal places (stroops). Reserve amounts are
// represented as scaled integers (BigInt) to avoid floating-point drift.
export const RESERVE_DECIMALS = 7;
const RESERVE_SCALE = 10n ** BigInt(RESERVE_DECIMALS);
// Upper bound: 2^63 - 1 stroops (~9.22e11 units) — matches Stellar int64 limits.
const MAX_RESERVE_STROOPS = 9223372036854775807n;

export type ReserveErrorCode =
    | 'EMPTY_RESERVE'
    | 'MALFORMED_RESERVE'
    | 'NEGATIVE_RESERVE'
    | 'RESERVE_OUT_OF_RANGE'
    | 'ACCESS_DENIED'
    | 'TIMEOUT'
    | 'RETRYABLE_NETWORK_ERROR';

export class ReserveError extends Error {
    readonly code: ReserveErrorCode;
    readonly retryable: boolean;

    constructor(code: ReserveErrorCode, message: string, retryable = false) {
        super(message);
        this.name = 'ReserveError';
        this.code = code;
        this.retryable = retryable;
    }
}

const RESERVE_PATTERN = /^[+-]?(?:\d+)(?:\.\d+)?$/;

/**
 * Parse a reserve amount string into fixed-precision stroops (BigInt).
 * Rejects empty, malformed, negative, and out-of-range values with
 * deterministic structured errors. Never uses floating point.
 */
export function parseReserveAmount(input: unknown): bigint {
    if (input === null || input === undefined) {
        throw new ReserveError('EMPTY_RESERVE', 'Reserve amount is required');
    }
    if (typeof input !== 'string') {
        throw new ReserveError('MALFORMED_RESERVE', 'Reserve amount must be a string');
    }
    const trimmed = input.trim();
    if (trimmed.length === 0) {
        throw new ReserveError('EMPTY_RESERVE', 'Reserve amount is empty');
    }
    if (!RESERVE_PATTERN.test(trimmed)) {
        throw new ReserveError('MALFORMED_RESERVE', 'Reserve amount is malformed');
    }
    if (trimmed.startsWith('-')) {
        throw new ReserveError('NEGATIVE_RESERVE', 'Reserve amount must not be negative');
    }
    const unsigned = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
    const [wholePart, fracPartRaw = ''] = unsigned.split('.');
    if (fracPartRaw.length > RESERVE_DECIMALS) {
        throw new ReserveError(
            'MALFORMED_RESERVE',
            `Reserve amount supports at most ${RESERVE_DECIMALS} decimal places`
        );
    }
    const fracPart = fracPartRaw.padEnd(RESERVE_DECIMALS, '0');
    const stroops = BigInt(wholePart) * RESERVE_SCALE + BigInt(fracPart || '0');
    if (stroops > MAX_RESERVE_STROOPS) {
        throw new ReserveError('RESERVE_OUT_OF_RANGE', 'Reserve amount exceeds supported range');
    }
    return stroops;
}

/**
 * Format stroops back to a canonical decimal string with fixed precision.
 */
export function formatReserveAmount(stroops: bigint): string {
    if (stroops < 0n) {
        throw new ReserveError('NEGATIVE_RESERVE', 'Reserve amount must not be negative');
    }
    if (stroops > MAX_RESERVE_STROOPS) {
        throw new ReserveError('RESERVE_OUT_OF_RANGE', 'Reserve amount exceeds supported range');
    }
    const whole = stroops / RESERVE_SCALE;
    const frac = (stroops % RESERVE_SCALE).toString().padStart(RESERVE_DECIMALS, '0');
    const trimmedFrac = frac.replace(/0+$/, '');
    return trimmedFrac.length > 0 ? `${whole}.${trimmedFrac}` : whole.toString();
}

/**
 * Compare two reserve amounts deterministically using fixed precision.
 * Returns -1, 0, or 1.
 */
export function compareReserveAmounts(a: unknown, b: unknown): -1 | 0 | 1 {
    const left = parseReserveAmount(a);
    const right = parseReserveAmount(b);
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

/**
 * Check whether a reserve amount meets or exceeds a required minimum.
 */
export function hasSufficientReserve(available: unknown, required: unknown): boolean {
    return compareReserveAmounts(available, required) >= 0;
}

/**
 * Classify a Horizon/network error into a deterministic structured error
 * without leaking raw provider payloads or secrets.
 */
export function classifyReserveError(error: unknown): ReserveError {
    if (error instanceof ReserveError) {
        return error;
    }
    const status = extractHttpStatus(error);
    if (status === 401 || status === 403) {
        return new ReserveError('ACCESS_DENIED', 'Access to reserve data was denied');
    }
    if (status === 408 || status === 504 || isTimeoutError(error)) {
        return new ReserveError('TIMEOUT', 'Reserve request timed out', true);
    }
    if (status === 429 || (status !== null && status >= 500)) {
        return new ReserveError('RETRYABLE_NETWORK_ERROR', 'Reserve request failed and may be retried', true);
    }
    if (isRetryableNetworkError(error)) {
        return new ReserveError('RETRYABLE_NETWORK_ERROR', 'Reserve request failed and may be retried', true);
    }
    return new ReserveError('RETRYABLE_NETWORK_ERROR', 'Reserve request failed', false);
}

function extractHttpStatus(error: unknown): number | null {
    if (!error || typeof error !== 'object') return null;
    const record = error as Record<string, unknown>;
    const direct = record.status ?? record.statusCode;
    if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
    const response = record.response;
    if (response && typeof response === 'object') {
        const status = (response as Record<string, unknown>).status;
        if (typeof status === 'number' && Number.isFinite(status)) return status;
    }
    return null;
}

function isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    const code = typeof record.code === 'string' ? record.code : '';
    return name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT';
}

function isRetryableNetworkError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : '';
    return (
        code === 'ECONNRESET' ||
        code === 'ECONNREFUSED' ||
        code === 'ENOTFOUND' ||
        code === 'EAI_AGAIN' ||
        code === 'EPIPE'
    );
}

/**
 * Fetch the reserve balance for an asset on an account using fixed precision.
 * Returns stroops as a BigInt. Throws structured ReserveError on failure.
 */
export async function getReserveBalance(
    publicKey: string,
    assetCode: string,
    assetIssuer?: string
): Promise<bigint> {
    if (!publicKey || typeof publicKey !== 'string') {
        throw new ReserveError('MALFORMED_RESERVE', 'Public key is required');
    }
    if (!assetCode || typeof assetCode !== 'string') {
        throw new ReserveError('MALFORMED_RESERVE', 'Asset code is required');
    }
    try {
        const account = await loadAccount(publicKey);
        const balance = account.balances.find((b) => {
            if (b.asset_type === 'native') {
                return assetCode === 'XLM';
            }
            const typed = b as { asset_code?: string; asset_issuer?: string };
            if (typed.asset_code !== assetCode) return false;
            if (assetIssuer && typed.asset_issuer !== assetIssuer) return false;
            return true;
        });
        if (!balance) {
            throw new ReserveError('EMPTY_RESERVE', 'No reserve balance found for asset');
        }
        return parseReserveAmount(balance.balance);
    } catch (error) {
        throw classifyReserveError(error);
    }
}
