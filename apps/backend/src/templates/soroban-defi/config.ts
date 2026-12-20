/**
 * Soroban DeFi template configuration.
 *
 * Example:
 * ```ts
 * import { config, ContractAddresses, normalizeSorobanNetwork } from './config';
 *
 * const contracts: ContractAddresses = config.contracts;
 * contracts.liquidityPool; // string | undefined
 * contracts.yieldFarm;     // string | undefined
 * contracts.tokenSwap;     // string | undefined
 *
 * const network = normalizeSorobanNetwork(process.env.SOROBAN_NETWORK);
 * ```
 */

/**
 * Addresses of the Soroban contracts used by the DeFi template.
 * All fields are optional so partially deployed environments remain valid,
 * and the index signature allows additional named contracts.
 */
export interface ContractAddresses {
  liquidityPool?: string;
  yieldFarm?: string;
  tokenSwap?: string;
  [contractName: string]: string | undefined;
}

/** Supported Soroban networks (explicit allowlist). */
export const SOROBAN_NETWORKS = ['testnet', 'futurenet', 'mainnet'] as const;

export type SorobanNetwork = (typeof SOROBAN_NETWORKS)[number];

/** Default network used when input is empty, malformed, or unsupported. */
export const DEFAULT_SOROBAN_NETWORK: SorobanNetwork = 'testnet';

/** Deterministic error codes returned by {@link normalizeSorobanNetwork}. */
export type SorobanNetworkErrorCode =
  | 'EMPTY_NETWORK'
  | 'MALFORMED_NETWORK'
  | 'UNSUPPORTED_NETWORK';

export interface SorobanNetworkValidationError {
  ok: false;
  code: SorobanNetworkErrorCode;
  message: string;
  /** Validated fallback network, always safe to use. */
  fallback: SorobanNetwork;
}

export interface SorobanNetworkValidationSuccess {
  ok: true;
  network: SorobanNetwork;
}

export type SorobanNetworkValidationResult =
  | SorobanNetworkValidationSuccess
  | SorobanNetworkValidationError;

const NETWORK_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

function isSorobanNetwork(value: string): value is SorobanNetwork {
  return (SOROBAN_NETWORKS as readonly string[]).includes(value);
}

/**
 * Validate and normalize a Soroban network identifier.
 *
 * - Trims surrounding whitespace and lowercases the input.
 * - Accepts only the explicit allowlist: `testnet`, `futurenet`, `mainnet`.
 * - Returns a deterministic error result (with a safe fallback) for empty,
 *   malformed, or unsupported values instead of silently coercing them.
 *
 * Error messages never include the raw input value, so no secrets or raw
 * provider payloads can leak through errors or logs.
 */
export function validateSorobanNetwork(
  input: unknown,
): SorobanNetworkValidationResult {
  if (input === undefined || input === null) {
    return {
      ok: false,
      code: 'EMPTY_NETWORK',
      message: 'Soroban network is required.',
      fallback: DEFAULT_SOROBAN_NETWORK,
    };
  }

  if (typeof input !== 'string') {
    return {
      ok: false,
      code: 'MALFORMED_NETWORK',
      message: 'Soroban network must be a string.',
      fallback: DEFAULT_SOROBAN_NETWORK,
    };
  }

  const normalized = input.trim().toLowerCase();

  if (normalized.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_NETWORK',
      message: 'Soroban network must not be empty.',
      fallback: DEFAULT_SOROBAN_NETWORK,
    };
  }

  if (!NETWORK_NAME_PATTERN.test(normalized)) {
    return {
      ok: false,
      code: 'MALFORMED_NETWORK',
      message: 'Soroban network has an invalid format.',
      fallback: DEFAULT_SOROBAN_NETWORK,
    };
  }

  if (!isSorobanNetwork(normalized)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_NETWORK',
      message: `Unsupported Soroban network. Supported networks: ${SOROBAN_NETWORKS.join(', ')}.`,
      fallback: DEFAULT_SOROBAN_NETWORK,
    };
  }

  return { ok: true, network: normalized };
}

/**
 * Normalize a Soroban network identifier, falling back to the default
 * network (`testnet`) when the input is empty, malformed, or unsupported.
 */
export function normalizeSorobanNetwork(input: unknown): SorobanNetwork {
  const result = validateSorobanNetwork(input);
  return result.ok ? result.network : result.fallback;
}

const validatedNetwork = validateSorobanNetwork(
  process.env.SOROBAN_NETWORK ?? DEFAULT_SOROBAN_NETWORK,
);

/**
 * Canonical URL used for this template.
 *
 * Kept as a constant so it can be referenced from metadata, sitemaps, and
 * canonical link tags without recomputing or normalizing at each call site.
 */
export const CANONICAL_URL = 'https://soroban-defi.example.com';

/**
 * Normalize a contract address value.
 *
 * - Trims surrounding whitespace.
 * - Treats empty / whitespace-only values as `undefined`.
 * - Rejects values that are not valid Soroban contract addresses (C... base32,
 *   56 characters) or Stellar account addresses (G... base32, 56 characters),
 *   returning `undefined` instead of propagating malformed input.
 */
export function normalizeContractAddress(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  // Soroban contract addresses start with 'C'; Stellar account addresses with 'G'.
  // Both are 56-character base32 strings (A-Z, 2-7).
  if (!/^[CG][A-Z2-7]{55}$/.test(trimmed)) {
    return undefined;
  }

  return trimmed;
}

/**
 * Normalize a canonical URL value.
 *
 * - Trims surrounding whitespace.
 * - Treats empty / whitespace-only values as `undefined`.
 * - Only accepts absolute `https:` URLs; anything else (malformed, relative,
 *   `http:`, `javascript:`, credentials in URL, etc.) is rejected and returns
 *   `undefined` so callers can fall back to {@link CANONICAL_URL}.
 */
export function normalizeCanonicalUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== 'https:') {
    return undefined;
  }

  // Reject embedded credentials to avoid leaking secrets into canonical links.
  if (parsed.username !== '' || parsed.password !== '') {
    return undefined;
  }

  // Drop query/hash fragments: canonical URLs should be stable and free of
  // tracking parameters or transient state.
  parsed.search = '';
  parsed.hash = '';

  // Normalize trailing slash on the path for deterministic output.
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }

  return parsed.toString();
}

/**
 * Resolve the canonical URL from an optional candidate value, falling back to
 * the template default when the candidate is empty or malformed.
 */
export function resolveCanonicalUrl(candidate?: unknown): string {
  return normalizeCanonicalUrl(candidate) ?? CANONICAL_URL;
}

/**
 * Normalize a map of contract addresses, dropping empty or malformed entries
 * deterministically.
 */
export function normalizeContractAddresses(
  addresses: Record<string, unknown> | undefined,
): ContractAddresses {
  const result: ContractAddresses = {};

  if (!addresses || typeof addresses !== 'object') {
    return result;
  }

  for (const [name, rawValue] of Object.entries(addresses)) {
    const normalized = normalizeContractAddress(rawValue);
    if (normalized !== undefined) {
      result[name] = normalized;
    }
  }

  return result;
}

export const config = {
  network: validatedNetwork.ok ? validatedNetwork.network : validatedNetwork.fallback,
  rpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: 'Test SDF Network ; September 2015',
  canonicalUrl: CANONICAL_URL,
  contracts: {
    liquidityPool: '',
    yieldFarm: '',
    tokenSwap: '',
  } as ContractAddresses,
} as const;