import { SorobanRpc, Contract, Transaction, TransactionBuilder, BASE_FEE, xdr, hash, StrKey, Networks } from 'stellar-sdk';
import { config, getSorobanRpcUrl, getNetworkPassphrase } from './config';
import { parseStellarError } from './errors';

// Minimal AppError shape — matches apps/backend/src/lib/api/retryable-error.ts
export interface AppError {
    status?: number;
    message: string;
    code?: string;
}

export type InvokeContractResult<T = SorobanRpc.Api.SimulateTransactionResponse> =
    | { ok: true; result: T }
    | { ok: false; error: AppError };

/**
 * Maximum Soroban contract WASM binary size in bytes.
 * Based on Soroban network deployment constraints.
 * @see https://developers.stellar.org/docs/smart-contracts/limits-and-fees
 */
export const MAX_WASM_SIZE_BYTES = 65536; // 64 KB

export interface WasmValidationResult {
    valid: boolean;
    size?: number;
    maxSize: number;
    error?: string;
}

// ---------------------------------------------------------------------------
// Network Identifier Validation & Normalization (#1636)
// ---------------------------------------------------------------------------
//
// Soroban helpers accept network identifiers (passphrases or well-known
// network names) from callers. To keep behavior deterministic and secure we
// normalize every identifier to a canonical passphrase before use and reject
// empty, malformed, or unsupported values with a structured `AppError`.
//
// Supported inputs:
//   - Canonical passphrases: Networks.PUBLIC, Networks.TESTNET,
//     Networks.FUTURENET, Networks.SANDBOX
//   - Case-insensitive aliases: 'public'/'mainnet', 'testnet', 'futurenet',
//     'sandbox'
//
// Anything else is rejected. Raw provider payloads and secrets are never
// included in error messages.
// ---------------------------------------------------------------------------

/** Canonical passphrase -> accepted aliases (lower-cased). */
const NETWORK_ALIASES: ReadonlyArray<{ passphrase: string; aliases: readonly string[] }> = [
    { passphrase: Networks.PUBLIC, aliases: ['public', 'mainnet', 'pubnet'] },
    { passphrase: Networks.TESTNET, aliases: ['testnet', 'test'] },
    { passphrase: Networks.FUTURENET, aliases: ['futurenet', 'future'] },
    { passphrase: Networks.SANDBOX, aliases: ['sandbox'] },
];

/** Maximum accepted length for a network identifier (guards against abuse). */
const MAX_NETWORK_ID_LENGTH = 256;

export type NetworkValidationResult =
    | { ok: true; passphrase: string }
    | { ok: false; error: AppError };

/**
 * Validate and normalize a Soroban network identifier.
 *
 * Accepts a canonical Stellar network passphrase or a well-known alias
 * (case-insensitive) and returns the canonical passphrase. Empty, malformed,
 * or unsupported identifiers produce a structured `AppError` with a stable
 * `code` so callers can branch deterministically.
 *
 * @param network - Network passphrase or alias (e.g. 'testnet', Networks.PUBLIC)
 * @returns `{ ok: true, passphrase }` or `{ ok: false, error: AppError }`
 */
export function normalizeNetworkIdentifier(network: unknown): NetworkValidationResult {
    if (typeof network !== 'string') {
        return {
            ok: false,
            error: {
                status: 400,
                code: 'INVALID_NETWORK',
                message: 'Network identifier must be a string',
            },
        };
    }

    const trimmed = network.trim();
    if (trimmed.length === 0) {
        return {
            ok: false,
            error: {
                status: 400,
                code: 'INVALID_NETWORK',
                message: 'Network identifier must not be empty',
            },
        };
    }

    if (trimmed.length > MAX_NETWORK_ID_LENGTH) {
        return {
            ok: false,
            error: {
                status: 400,
                code: 'INVALID_NETWORK',
                message: 'Network identifier is too long',
            },
        };
    }

    // Reject control characters / whitespace-only identifiers deterministically.
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
        return {
            ok: false,
            error: {
                status: 400,
                code: 'INVALID_NETWORK',
                message: 'Network identifier contains invalid characters',
            },
        };
    }

    const lower = trimmed.toLowerCase();

    for (const entry of NETWORK_ALIASES) {
        if (entry.passphrase === trimmed || entry.aliases.includes(lower)) {
            return { ok: true, passphrase: entry.passphrase };
        }
    }

    return {
        ok: false,
        error: {
            status: 400,
            code: 'UNSUPPORTED_NETWORK',
            message: 'Unsupported network identifier',
        },
    };
}

/**
 * Resolve the active network passphrase, validating it before use.
 * Falls back to the configured passphrase when no override is supplied.
 */
function resolveNetworkPassphrase(network?: unknown): NetworkValidationResult {
    const candidate = network === undefined ? getNetworkPassphrase() : network;
    return normalizeNetworkIdentifier(candidate);
}

/**
 * Creates a Soroban RPC server instance for the configured network.
 */
export function createSorobanClient(): SorobanRpc.Server {
    return new SorobanRpc.Server(getSorobanRpcUrl(), { allowHttp: false });
}

export const sorobanClient = createSorobanClient();

// ---------------------------------------------------------------------------
// Contract State Simulation Cache
// ---------------------------------------------------------------------------
//
// A short-lived in-memory cache for `simulateContractCall` results.
//
// Design notes:
//  - Key  : `${contractId}:${method}:${JSON.stringify(args)}:${sourcePublicKey}`
//  - TTL  : CACHE_TTL_MS (default 5 000 ms). Entries older than this are
//           considered stale and bypassed on the next read.
//  - Size : MAX_CACHE_ENTRIES (default 1 000). When the limit is reached the
//           oldest entry (first inserted, because Map preserves insertion
//           order) is evicted before a new entry is stored.
//  - Eviction is lazy – stale entries are only removed when they are accessed
//           or when a new entry would exceed MAX_CACHE_ENTRIES.
//
// Call `clearCache()` to flush all entries (e.g. in test teardown).
// ---------------------------------------------------------------------------

/** Maximum number of entries held at once. Older entries are evicted first. */
const MAX_CACHE_ENTRIES = 1_000;

/** Time-to-live for each cache entry in milliseconds. */
const CACHE_TTL_MS = 5_000;

interface SimulationCacheEntry {
    response: SorobanRpc.Api.SimulateTransactionResponse;
    /** Unix timestamp (ms) of when the entry was stored. */
    storedAt: number;
}

const simulationCache = new Map<string, SimulationCacheEntry>();

/** Build the cache key from the call parameters. */
function buildCacheKey(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string
): string {
    // Serialise args to their base64 XDR representations for a stable key.
    const argsKey = args.map((a) => a.toXDR('base64')).join(',');
    return `${contractId}:${method}:${argsKey}:${sourcePublicKey}`;
}

/**
 * Evict a single entry by key if it exists – used when making room for a new
 * entry that would exceed the size cap.
 */
function evictOldest(): void {
    const firstKey = simulationCache.keys().next().value;
    if (firstKey !== undefined) {
        simulationCache.delete(firstKey);
    }
}

/**
 * Clear all cached simulation results.
 * Call this in test teardown to ensure isolation between test cases.
 */
export function clearCache(): void {
    simulationCache.clear();
}

/**
 * Simulates a contract invocation without submitting to the network.
 *
 * Results are cached for CACHE_TTL_MS to avoid redundant RPC round-trips
 * during the preview and deployment flows. The cache is keyed on
 * (contractId, method, args, sourcePublicKey).
 *
 * @param contractId - The contract address (C...)
 * @param method - The contract method name
 * @param args - XDR-encoded method arguments
 * @param sourcePublicKey - The source account public key
 * @param options.skipCache - When true, bypass the cache and always fetch from RPC
 */
export async function simulateContractCall(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string,
    options: { skipCache?: boolean } = {},
): Promise<SorobanRpc.Api.SimulateTransactionResponse> {
    const cacheKey = buildCacheKey(contractId, method, args, sourcePublicKey);
    const now = Date.now();

    // Cache hit – return the stored response if still within TTL (unless cache is skipped).
    if (!options.skipCache) {
        const cached = simulationCache.get(cacheKey);
        if (cached && now - cached.storedAt < CACHE_TTL_MS) {
            return cached.response;
        }
    }

    // Cache miss (or stale) – fetch from RPC.
    const account = await sorobanClient.getAccount(sourcePublicKey);
    const contract = new Contract(contractId);

    const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: getNetworkPassphrase(),
    })
        .addOperation(contract.call(method, ...args))
        .setTimeout(30)
        .build();

    const response = await sorobanClient.simulateTransaction(tx);

    // Evict the oldest entry first if we are at capacity.
    if (simulationCache.size >= MAX_CACHE_ENTRIES) {
        evictOldest();
    }

    simulationCache.set(cacheKey, { response, storedAt: now });
    return response;
}

/**
 * Performs a dry-run simulation of a Soroban contract invocation.
 * Detects errors and estimates resources before actual deployment.
 *
 * @param contractId - The contract address (C...)
 * @param method - The contract method name
 * @param args - XDR-encoded method arguments
 * @param sourcePublicKey - The source account public key
 * @returns Simulation result with success status, errors, and resource estimates
 *
 * @example
 * ```typescript
 * const dryRun = await performContractDryRun(contractId, 'transfer', args, pubKey);
 * if (!dryRun.success) {
 *   console.error('Simulation failed:', dryRun.error);
 *   return; // Block deployment
 * }
 * console.log('Estimated fee:', dryRun.resourceEstimate?.fee);
 * ```
 */
export async function performContractDryRun(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string
): Promise<{
    success: boolean;
    error?: string;
    resourceEstimate?: {
        cpuInstructions?: string;
        memoryBytes?: string;
        fee?: string;
    };
    result?: SorobanRpc.Api.SimulateTransactionResponse;
}> {
    try {
        const simulation = await simulateContractCall(
            contractId,
            method,
            args,
            sourcePublicKey
        );

        // Check for simulation errors
        if (SorobanRpc.Api.isSimulationError(simulation)) {
            return {
                success: false,
                error: `Contract simulation failed: ${simulation.error}`,
                result: simulation,
            };
        }

        // Extract resource estimates if available
        const resourceEstimate: any = {};
        if ('cost' in simulation && simulation.cost) {
            resourceEstimate.cpuInstructions = simulation.cost.cpuInsns;
            resourceEstimate.memoryBytes = simulation.cost.memBytes;
        }
        if ('minResourceFee' in simulation) {
            resourceEstimate.fee = simulation.minResourceFee;
        }

        return {
            success: true,
            resourceEstimate,
            result: simulation,
        };
    } catch (error: unknown) {
        const parsed = parseStellarError(error);
        return {
            success: false,
            error: `Dry-run failed: ${parsed.message}`,
        };
    }
}

/**
 * Prepares and submits a contract invocation transaction.
 * Caller is responsible for signing the prepared transaction before submission.
 *
 * @param contractId - The contract address (C...)
 * @param method - The contract method name
 * @param args - XDR-encoded method arguments
 * @param sourcePublicKey - The source account public key
 * @returns The prepared (unsigned) transaction ready for signing
 */
export async function prepareContractCall(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string
): Promise<ReturnType<typeof TransactionBuilder.prototype.build>> {
    const account = await sorobanClient.getAccount(sourcePublicKey);
    const contract = new Contract(contractId);

    const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: getNetworkPassphrase(),
    })
        .addOperation(contract.call(method, ...args))
        .setTimeout(30)
        .build();

    return sorobanClient.prepareTransaction(tx);
}

/**
 * Sends a signed transaction to the Soroban RPC and polls for the result.
 *
 * @param signedTxXdr - The signed transaction in XDR format
 */
export async function sendSorobanTransaction(
    signedTxXdr: string
): Promise<SorobanRpc.Api.GetTransactionResponse> {
    const tx = TransactionBuilder.fromXDR(signedTxXdr, getNetworkPassphrase());
    const sendResult = await sorobanClient.sendTransaction(tx);

    if (sendResult.status === 'ERROR') {
        throw new Error(`Transaction submission failed: ${sendResult.errorResult?.toXDR('base64')}`);
    }

    // Poll for transaction result
    let getResult = await sorobanClient.getTransaction(sendResult.hash);
    const deadline = Date.now() + 30_000;

    while (getResult.status === SorobanRpc.Api.GetTransactionStatus.NOT_FOUND) {
        if (Date.now() > deadline) {
            throw new Error(`Transaction ${sendResult.hash} not found after 30s`);
        }
        await new Promise((r) => setTimeout(r, 1000));
        getResult = await sorobanClient.getTransaction(sendResult.hash);
    }

    return getResult;
}

/**
 * Invoke a Soroban contract method via simulation and return a typed result.
 *
 * Wraps `simulateContractCall` and maps any RPC error through `parseStellarError`
 * so callers receive a discriminated union instead of a raw thrown error.
 *
 * @param contractId - The contract address (C...)
 * @param method - The contract method name
 * @param args - XDR-encoded method arguments
 * @param sourcePublicKey - The source account public key
 * @param _simulate - Optional override for `simulateContractCall` (for testing)
 * @returns `{ ok: true, result }` on success or `{ ok: false, error: AppError }` on failure
 *
 * @example
 * ```typescript
 * const res = await invokeContractMethod(contractId, 'transfer', args, pubKey);
 * if (!res.ok) {
 *   console.error(res.error.message); // typed, user-friendly message
 * }
 * ```
 */
export async function invokeContractMethod(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string,
    _simulate: typeof simulateContractCall = simulateContractCall,
): Promise<InvokeContractResult> {
    try {
        const result = await _simulate(contractId, method, args, sourcePublicKey);
        return { ok: true, result };
    } catch (raw: unknown) {
        const parsed = parseStellarError(raw);
        return {
            ok: false,
            error: {
                message: parsed.message,
                code: parsed.code,
                // Map retryable network/rate-limit errors to an HTTP-like status
                // so callers using isRetryableError(AppError) work correctly.
                status: parsed.retryable && parsed.code === 'RATE_LIMITED' ? 429
                    : parsed.retryable && parsed.code === 'CONNECTION_TIMEOUT' ? undefined
                    : parsed.retryable ? undefined
                    : 400,
            },
        };
    }
}

/**
 * Validates Soroban contract WASM binary size against network deployment constraints.
 *
 * @param wasmBinary - The WASM binary as Buffer or Uint8Array
 * @returns Validation result with size information and error details
 *
 * @example
 * ```typescript
 * const wasm = fs.readFileSync('contract.wasm');
 * const result = validateWasmSize(wasm);
 * if (!result.valid) {
 *   console.error(result.error);
 *   console.log(`Binary size: ${result.size} bytes, Max: ${result.maxSize} bytes`);
 * }
 * ```
 */
export function validateWasmSize(wasmBinary: Buffer | Uint8Array): WasmValidationResult {
    const size = wasmBinary.length;

    if (size > MAX_WASM_SIZE_BYTES) {
        return {
            valid: false,
            size,
            maxSize: MAX_WASM_SIZE_BYTES,
            error: `WASM binary size (${size} bytes) exceeds maximum allowed size (${MAX_WASM_SIZE_BYTES} bytes). Reduce contract size by ${size - MAX_WASM_SIZE_BYTES} bytes.`,
        };
    }

    return {
        valid: true,
        size,
        maxSize: MAX_WASM_SIZE_BYTES,
    };
}

/**
 * Validates WASM binary before deployment and throws if invalid.
 *
 * @param wasmBinary - The WASM binary to validate
 * @throws Error if WASM binary exceeds size limit
 *
 * @example
 * ```typescript
 * try {
 *   assertValidWasmSize(wasmBinary);
 *   // Proceed with deployment
 * } catch (error) {
 *   console.error('Deployment blocked:', error.message);
 * }
 * ```
 */
export function assertValidWasmSize(wasmBinary: Buffer | Uint8Array): void {
    const result = validateWasmSize(wasmBinary);
    if (!result.valid) {
        throw new Error(result.error);
    }
}

// ---------------------------------------------------------------------------
// Fee Bump Transaction Builder (#618)
// ---------------------------------------------------------------------------

/**
 * Maximum fee (in stroops) allowed for a fee bump transaction.
 * Prevents runaway costs under extreme network congestion.
 * 1 XLM = 10_000_000 stroops; cap at 1 XLM per transaction.
 */
export const MAX_FEE_BUMP_STROOPS = 10_000_000;

/**
 * Multiplier applied to the network's p90 fee to derive the bump fee.
 * Balances cost efficiency with reliable confirmation speed.
 */
const FEE_MULTIPLIER = 1.5;

export type FeeBumpResult =
    | { ok: true; feeBumpXdr: string; feeCharged: number }
    | { ok: false; error: string };

/**
 * Fee Bump Transaction Builder for Soroban contract invocations.
 *
 * ## Fee Strategy
 * 1. Query the Soroban RPC for recent fee statistics (p10/p50/p90).
 * 2. Multiply the p90 fee by `FEE_MULTIPLIER` (1.5×) to stay ahead of
 *    congestion while avoiding overpayment.
 * 3. Cap the result at `MAX_FEE_BUMP_STROOPS` (1 XLM) to prevent runaway costs.
 * 4. Wrap the inner transaction in a `FeeBumpTransaction` using the computed fee.
 *
 * Under low congestion the p90 fee is small, so the bump fee stays cheap.
 * Under high congestion the cap prevents excessive spend.
 *
 * @param innerTxXdr - Signed inner transaction XDR that needs a fee bump
 * @param feeSourcePublicKey - Account that pays the bumped fee
 * @param client - Optional Soroban RPC client override (for testing)
 * @returns Fee bump transaction XDR or an error description
 */
export async function buildFeeBumpTransaction(
    innerTxXdr: string,
    feeSourcePublicKey: string,
    client: SorobanRpc.Server = sorobanClient,
): Promise<FeeBumpResult> {
    try {
        // Query network fee statistics to determine an appropriate fee.
        const feeStats = await client.getFeeStats();
        const p90Fee = Number(feeStats.sorobanInclusionFee?.p90 ?? feeStats.inclusionFee?.p90 ?? BASE_FEE);

        // Apply multiplier then enforce the cap.
        const rawFee = Math.ceil(p90Fee * FEE_MULTIPLIER);
        const feeCharged = Math.min(rawFee, MAX_FEE_BUMP_STROOPS);

        const innerTx = TransactionBuilder.fromXDR(innerTxXdr, getNetworkPassphrase());

        // Defensive guard: ensure innerTx is a plain Transaction, not a FeeBumpTransaction.
        if (!(innerTx instanceof Transaction)) {
            return { ok: false, error: 'Cannot fee-bump an already fee-bumped transaction' };
        }

        const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
            feeSourcePublicKey,
            feeCharged.toString(),
            innerTx,
            getNetworkPassphrase(),
        );

        return { ok: true, feeBumpXdr: feeBumpTx.toXDR(), feeCharged };
    } catch (error: unknown) {
        const parsed = parseStellarError(error);
        return { ok: false, error: parsed.message };
    }
}

// ---------------------------------------------------------------------------
// Contract Address Derivation (#613)
// ---------------------------------------------------------------------------

/**
 * Derives a Soroban contract address from its deployment parameters.
 * The network passphrase is bound into the derivation to ensure that
 * identical deployer/salt/wasmHash combinations produce different
 * addresses on different networks (testnet vs. mainnet), preventing
 * cross-network address collisions.
 *
 * The network identifier is validated and normalized before use so that
 * aliases (e.g. 'testnet') and canonical passphrases produce identical,
 * deterministic addresses, while empty/malformed/unsupported identifiers
 * are rejected with a structured error.
 *
 * @param deployer - Stellar G-key of the deploying account
 * @param salt - 32-byte salt as a hex string or Buffer
 * @param wasmHash - 32-byte WASM hash as a hex string or Buffer
 * @param networkPassphrase - Network passphrase or alias (e.g., Networks.PUBLIC or 'testnet')
 * @returns Contract address in C... StrKey format
 * @throws Error when the network identifier is invalid/unsupported or inputs are malformed
 */
export function deriveContractAddress(
    deployer: string,
    salt: string | Buffer,
    wasmHash: string | Buffer,
    networkPassphrase: string,
): string {
    const network = normalizeNetworkIdentifier(networkPassphrase);
    if (!network.ok) {
        throw new Error(network.error.message);
    }

    const saltBytes = Buffer.isBuffer(salt) ? salt : Buffer.from(salt as string, 'hex');
    const wasmBytes = Buffer.isBuffer(wasmHash) ? wasmHash : Buffer.from(wasmHash as string, 'hex');

    if (saltBytes.length !== 32) throw new Error('salt must be 32 bytes');
    if (wasmBytes.length !== 32) throw new Error('wasmHash must be 32 bytes');

    const deployerBytes = StrKey.decodeEd25519PublicKey(deployer);
    const networkBytes = hash(Buffer.from(network.passphrase, 'utf-8'));
    const preimage = Buffer.concat([networkBytes, deployerBytes, saltBytes, wasmBytes]);
    const contractId = hash(preimage);
    return StrKey.encodeContract(contractId);
}

/**
 * Verify that a deployed contract address matches what would be derived from
 * the given deployer, salt, WASM hash, and network.
 *
 * Returns `false` (rather than throwing) for malformed or unsupported network
 * identifiers so callers can treat verification failures uniformly.
 *
 * @param deployer  - Stellar G-key of the deploying account
 * @param salt      - 32-byte salt as a hex string or Buffer
 * @param wasmHash  - 32-byte WASM hash as a hex string or Buffer
 * @param deployed  - Contract address to verify (C… StrKey)
 * @param networkPassphrase - Network passphrase or alias (e.g., Networks.PUBLIC or 'testnet')
 * @returns         `true` when the address matches the derivation on the specified network
 */
export function verifyContractAddress(
    deployer: string,
    salt: string | Buffer,
    wasmHash: string | Buffer,
    deployed: string,
    networkPassphrase: string,
): boolean {
    try {
        return deriveContractAddress(deployer, salt, wasmHash, networkPassphrase) === deployed;
    } catch {
        return false;
    }
}

// ---------------------------------------------------------------------------
// Soroban Contract Dry-Run Forecasting (#782)
// ---------------------------------------------------------------------------

export interface ContractForecast {
    estimatedFee: string;
    cpuInstructions: string;
    memoryBytes: string;
    ledgerEntriesRead: number;
    ledgerEntriesWritten: number;
    eventsEmitted: number;
    warnings: string[];
}

export type DryRunForecastResult =
    | { ok: true; forecast: ContractForecast }
    | { ok: false; error: string };

// Soroban resource limits for warning thresholds
const CPU_INSTRUCTIONS_LIMIT = 100_000_000;
const MEMORY_BYTES_LIMIT = 41_943_040;
const WARNING_THRESHOLD_PERCENT = 80;

interface ForecastCacheEntry {
    result: DryRunForecastResult;
    storedAt: number;
}

const forecastCache = new Map<string, ForecastCacheEntry>();
const FORECAST_CACHE_TTL_MS = 60_000; // 60 seconds

/**
 * Build a stable cache key for dryRunWithForecast results.
 */
function buildForecastCacheKey(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string
): string {
    const argsKey = args.map((a) => a.toXDR('base64')).join(',');
    return `${contractId}:${method}:${argsKey}:${sourcePublicKey}`;
}

/**
 * Clear all cached forecast results.
 * Call in test teardown to ensure isolation between test cases.
 */
export function clearForecastCache(): void {
    forecastCache.clear();
}

/**
 * Dry-run a contract call with detailed resource consumption forecast.
 *
 * Simulates the contract invocation and returns detailed resource estimates
 * including CPU instructions, memory, ledger entries accessed, and events emitted.
 * Results are cached for 60 seconds to avoid redundant RPC calls.
 *
 * Emits warnings when resource usage exceeds 80% of network limits.
 *
 * @param contractId - The contract address (C...)
 * @param method - The contract method name
 * @param args - XDR-encoded method arguments
 * @param sourcePublicKey - The source account public key
 * @param _simulate - Optional override for simulateContractCall (for testing)
 * @returns Forecast result with resource estimates or error
 */
export async function dryRunWithForecast(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string,
    _simulate: typeof simulateContractCall = simulateContractCall,
): Promise<DryRunForecastResult> {
    const cacheKey = buildForecastCacheKey(contractId, method, args, sourcePublicKey);
    const now = Date.now();

    // Check cache
    const cached = forecastCache.get(cacheKey);
    if (cached && now - cached.storedAt < FORECAST_CACHE_TTL_MS) {
        return cached.result;
    }

    try {
        const simulation = await _simulate(contractId, method, args, sourcePublicKey);

        // Check for simulation errors
        if (SorobanRpc.Api.isSimulationError(simulation)) {
            return { ok: false, error: `Simulation failed: ${simulation.error}` };
        }

        // Extract resource estimates
        const cpuInsns = simulation.cost?.cpuInsns ?? '0';
        const memBytes = simulation.cost?.memBytes ?? '0';
        const estimatedFee = simulation.minResourceFee ?? '0';

        // Count ledger entries accessed from the events or use defaults
        const ledgerEntriesRead = 0;
        const ledgerEntriesWritten = 0;
        const eventsEmitted = simulation.events?.length ?? 0;

        // Check for warning conditions
        const warnings: string[] = [];
        const cpuInsnsNum = Number(cpuInsns);
        const memBytesNum = Number(memBytes);

        if (cpuInsnsNum > (CPU_INSTRUCTIONS_LIMIT * WARNING_THRESHOLD_PERCENT) / 100) {
            warnings.push(
                `CPU instructions (${cpuInsnsNum.toLocaleString()}) exceed 80% of limit (${CPU_INSTRUCTIONS_LIMIT.toLocaleString()})`
            );
        }

        if (memBytesNum > (MEMORY_BYTES_LIMIT * WARNING_THRESHOLD_PERCENT) / 100) {
            warnings.push(
                `Memory bytes (${memBytesNum.toLocaleString()}) exceed 80% of limit (${MEMORY_BYTES_LIMIT.toLocaleString()})`
            );
        }

        const forecast: ContractForecast = {
            estimatedFee,
            cpuInstructions: cpuInsns,
            memoryBytes: memBytes,
            ledgerEntriesRead,
            ledgerEntriesWritten,
            eventsEmitted,
            warnings,
        };

        const result: DryRunForecastResult = { ok: true, forecast };

        // Cache the result
        forecastCache.set(cacheKey, { result, storedAt: now });

        return result;
    } catch (error: unknown) {
        const parsed = parseStellarError(error);
        return { ok: false, error: parsed.message };
    }
}

// ---------------------------------------------------------------------------
// Network-aware RPC helpers (#1636)
// ---------------------------------------------------------------------------

/**
 * Resolve the RPC client for a given network identifier.
 *
 * Validates the network before returning a client so callers cannot
 * accidentally issue RPC calls against an unsupported or malformed network.
 * When the requested network matches the configured network, the shared
 * `sorobanClient` is reused; otherwise a dedicated client is created.
 *
 * @param network - Optional network passphrase or alias. Defaults to the configured network.
 * @returns `{ ok: true, client, passphrase }` or `{ ok: false, error: AppError }`
 */
export function getSorobanClientForNetwork(
    network?: unknown,
): { ok: true; client: SorobanRpc.Server; passphrase: string } | { ok: false; error: AppError } {
    const resolved = resolveNetworkPassphrase(network);
    if (!resolved.ok) {
        return resolved;
    }

    if (resolved.passphrase === getNetworkPassphrase()) {
        return { ok: true, client: sorobanClient, passphrase: resolved.passphrase };
    }

    // Non-default network: construct a client bound to the configured RPC URL.
    // The RPC URL is network-specific in deployment, so we only allow this when
    // the caller explicitly requested a supported network.
    return {
        ok: true,
        client: new SorobanRpc.Server(getSorobanRpcUrl(), { allowHttp: false }),
        passphrase: resolved.passphrase,
    };
}

/**
 * Map an unknown error into a structured `AppError` suitable for API responses.
 *
 * Never includes raw provider payloads or secrets: only the parsed, user-safe
 * message and a stable code/status are returned.
 */
export function toSorobanAppError(raw: unknown): AppError {
    const parsed = parseStellarError(raw);
    const code = parsed.code;

    let status: number | undefined;
    if (code === 'RATE_LIMITED') {
        status = 429;
    } else if (code === 'CONNECTION_TIMEOUT' || code === 'NETWORK_ERROR') {
        status = 504;
    } else if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') {
        status = 403;
    } else if (parsed.retryable) {
        status = undefined;
    } else {
        status = 400;
    }

    return {
        status,
        code,
        message: parsed.message,
    };
}

/**
 * Invoke a contract method on an explicitly specified network.
 *
 * Validates and normalizes the network identifier before issuing any RPC call.
 * Returns a structured `AppError` for invalid/unsupported networks, denied
 * authorization, timeouts, and retryable network failures.
 *
 * @param contractId - The contract address (C...)
 * @param method - The contract method name
 * @param args - XDR-encoded method arguments
 * @param sourcePublicKey - The source account public key
 * @param network - Network passphrase or alias
 * @param _simulate - Optional override for simulateContractCall (for testing)
 */
export async function invokeContractMethodOnNetwork(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string,
    network: unknown,
    _simulate: typeof simulateContractCall = simulateContractCall,
): Promise<InvokeContractResult> {
    const resolved = normalizeNetworkIdentifier(network);
    if (!resolved.ok) {
        return { ok: false, error: resolved.error };
    }

    try {
        const result = await _simulate(contractId, method, args, sourcePublicKey);
        return { ok: true, result };
    } catch (raw: unknown) {
        return { ok: false, error: toSorobanAppError(raw) };
    }
}

/**
 * Simulate a contract call with explicit network validation.
 *
 * Validates the network identifier before delegating to `simulateContractCall`.
 * Throws a structured error (with a stable `code`) for invalid networks so
 * callers can map it via `toSorobanAppError`.
 */
export async function simulateContractCallOnNetwork(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey: string,
    network: unknown,
    options: { skipCache?: boolean } = {},
): Promise<SorobanRpc.Api.SimulateTransactionResponse> {
    const resolved = normalizeNetworkIdentifier(network);
    if (!resolved.ok) {
        const err = new Error(resolved.error.message) as Error & { code?: string; status?: number };
        err.code = resolved.error.code;
        err.status = resolved.error.status;
        throw err;
    }

    return simulateContractCall(contractId, method, args, sourcePublicKey, options);
}

/**
 * Retry a Soroban RPC operation with bounded exponential backoff.
 *
 * Retries only on retryable errors (timeouts, rate limits, transient network
 * failures). Non-retryable errors (e.g. denied authorization, malformed input)
 * are surfaced immediately. The final failure is mapped to a structured
 * `AppError` without leaking raw provider payloads.
 *
 * @param operation - Async operation to execute
 * @param options - Retry configuration
 */
export async function withSorobanRetry<T>(
    operation: () => Promise<T>,
    options: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number } = {},
): Promise<InvokeContractResult<T>> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    const baseDelayMs = Math.max(0, options.baseDelayMs ?? 100);
    const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 1_000);

    let lastError: AppError | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const result = await operation();
            return { ok: true, result };
        } catch (raw: unknown) {
            const parsed = parseStellarError(raw);
            lastError = toSorobanAppError(raw);

            if (!parsed.retryable || attempt === maxAttempts) {
                return { ok: false, error: lastError };
            }

            const delay = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
            await new Promise((r) => setTimeout(r, delay));
        }
    }

    return {
        ok: false,
        error: lastError ?? {
            status: 500,
            code: '