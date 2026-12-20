/**
 * Soroban DeFi template configuration.
 *
 * Example:
 * ```ts
 * import {
 *   config,
 *   ContractAddresses,
 *   validateContractAddresses,
 *   normalizeCanonicalUrl,
 * } from './templates/soroban-defi';
 *
 * const addresses: ContractAddresses = {
 *   liquidityPool: 'C...',
 *   yieldFarm: 'C...',
 *   tokenSwap: 'C...',
 * };
 *
 * validateContractAddresses(addresses);
 * const canonicalUrl = normalizeCanonicalUrl(config.canonicalUrl);
 * ```
 */

export interface ContractAddresses {
  liquidityPool?: string;
  yieldFarm?: string;
  tokenSwap?: string;
  [contract: string]: string | undefined;
}

export type SorobanNetwork = 'mainnet' | 'testnet' | 'futurenet' | 'local';

export interface NetworkConfig {
  network: SorobanNetwork;
  rpcUrl?: string;
  networkPassphrase?: string;
}

export const SUPPORTED_NETWORKS: readonly SorobanNetwork[] = [
  'mainnet',
  'testnet',
  'futurenet',
  'local',
] as const;

/**
 * Soroban contract identifiers are StrKey-encoded public keys: a single
 * uppercase `C` prefix followed by 55 base32 characters (A-Z, 2-7).
 */
const SOROBAN_CONTRACT_ID_PATTERN = /^C[A-Z2-7]{55}$/;

/**
 * Contract keys used in the template configuration. Keys are snake_case
 * identifiers; arbitrary additional contracts are allowed as long as they
 * follow the same shape.
 */
const CONTRACT_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

export class SorobanConfigError extends Error {
  readonly field: string;
  readonly reason: 'empty' | 'malformed' | 'unsupported';

  constructor(field: string, reason: 'empty' | 'malformed' | 'unsupported', message: string) {
    super(message);
    this.name = 'SorobanConfigError';
    this.field = field;
    this.reason = reason;
  }
}

/**
 * Returns true when the value is a syntactically valid Soroban contract
 * identifier. Never throws.
 */
export function isValidContractAddress(value: unknown): value is string {
  return typeof value === 'string' && SOROBAN_CONTRACT_ID_PATTERN.test(value);
}

/**
 * Validates a single contract address. Optional fields may be omitted or
 * `undefined`, preserving backward compatibility for partial configurations.
 *
 * Error messages intentionally omit the offending value so that sensitive
 * configuration is never echoed back to callers or logs.
 */
export function validateContractAddress(field: string, value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string') {
    throw new SorobanConfigError(field, 'malformed', `Contract address for "${field}" must be a string`);
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    throw new SorobanConfigError(field, 'empty', `Contract address for "${field}" must not be empty`);
  }

  if (!SOROBAN_CONTRACT_ID_PATTERN.test(trimmed)) {
    throw new SorobanConfigError(
      field,
      'malformed',
      `Contract address for "${field}" is not a valid Soroban contract identifier`,
    );
  }

  return trimmed;
}

/**
 * Validates all contract addresses in a configuration object. Optional fields
 * may be omitted. Returns a normalized copy with trimmed values.
 */
export function validateContractAddresses(addresses: ContractAddresses): ContractAddresses {
  if (addresses === null || typeof addresses !== 'object' || Array.isArray(addresses)) {
    throw new SorobanConfigError('addresses', 'malformed', 'Contract addresses must be an object');
  }

  const normalized: ContractAddresses = {};

  for (const [key, value] of Object.entries(addresses)) {
    if (!CONTRACT_KEY_PATTERN.test(key)) {
      throw new SorobanConfigError(
        key,
        'malformed',
        `Contract key "${key}" must be a lowercase snake_case identifier`,
      );
    }

    const validated = validateContractAddress(key, value);
    if (validated !== undefined) {
      normalized[key] = validated;
    }
  }

  return normalized;
}

/**
 * Validates network-related configuration. Rejects unsupported networks and
 * malformed RPC URLs deterministically without echoing sensitive values.
 */
export function validateNetworkConfig(networkConfig: NetworkConfig): NetworkConfig {
  if (networkConfig === null || typeof networkConfig !== 'object' || Array.isArray(networkConfig)) {
    throw new SorobanConfigError('network', 'malformed', 'Network configuration must be an object');
  }

  const { network, rpcUrl, networkPassphrase } = networkConfig;

  if (typeof network !== 'string' || network.trim().length === 0) {
    throw new SorobanConfigError('network', 'empty', 'Network must be specified');
  }

  if (!SUPPORTED_NETWORKS.includes(network as SorobanNetwork)) {
    throw new SorobanConfigError(
      'network',
      'unsupported',
      `Unsupported network; expected one of: ${SUPPORTED_NETWORKS.join(', ')}`,
    );
  }

  if (rpcUrl !== undefined) {
    if (typeof rpcUrl !== 'string' || rpcUrl.trim().length === 0) {
      throw new SorobanConfigError('rpcUrl', 'empty', 'RPC URL must not be empty when provided');
    }

    let parsed: URL;
    try {
      parsed = new URL(rpcUrl.trim());
    } catch {
      throw new SorobanConfigError('rpcUrl', 'malformed', 'RPC URL is not a valid URL');
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new SorobanConfigError('rpcUrl', 'malformed', 'RPC URL must use http or https');
    }
  }

  if (networkPassphrase !== undefined) {
    if (typeof networkPassphrase !== 'string' || networkPassphrase.trim().length === 0) {
      throw new SorobanConfigError(
        'networkPassphrase',
        'empty',
        'Network passphrase must not be empty when provided',
      );
    }
  }

  return {
    network: network as SorobanNetwork,
    ...(rpcUrl !== undefined ? { rpcUrl: rpcUrl.trim() } : {}),
    ...(networkPassphrase !== undefined ? { networkPassphrase: networkPassphrase.trim() } : {}),
  };
}

/**
 * Canonical URL metadata for the Soroban DeFi template.
 */
export interface CanonicalUrlMetadata {
  /** Canonical, normalized URL for the template. */
  url: string;
  /** Optional alternate/legacy URLs that should redirect to the canonical URL. */
  aliases: readonly string[];
}

const CANONICAL_URL = 'https://templates.example.com/soroban-defi';
const CANONICAL_URL_ALIASES: readonly string[] = [
  'https://templates.example.com/soroban-defi/',
  'https://templates.example.com/templates/soroban-defi',
];

/**
 * Normalizes a template URL so that equivalent inputs map to the same
 * canonical form. Throws on malformed or non-http(s) input.
 *
 * - Lowercases scheme and host.
 * - Removes default ports (80 for http, 443 for https).
 * - Removes trailing slashes from the path (except for root "/").
 * - Drops query strings and fragments.
 */
export function normalizeCanonicalUrl(input: string): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error('Canonical URL must be a non-empty string');
  }

  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new Error(`Invalid canonical URL: ${input}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported canonical URL protocol: ${parsed.protocol}`);
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const port =
    parsed.port &&
    !((protocol === 'http:' && parsed.port === '80') ||
      (protocol === 'https:' && parsed.port === '443'))
      ? `:${parsed.port}`
      : '';

  let pathname = parsed.pathname || '/';
  if (pathname.length > 1) {
    pathname = pathname.replace(/\/+$/, '');
  }

  return `${protocol}//${host}${port}${pathname}`;
}

/**
 * Validates whether a URL matches the template's canonical URL or one of its
 * known aliases (after normalization).
 */
export function isCanonicalTemplateUrl(input: string): boolean {
  let normalized: string;
  try {
    normalized = normalizeCanonicalUrl(input);
  } catch {
    return false;
  }

  if (normalized === normalizeCanonicalUrl(CANONICAL_URL)) {
    return true;
  }

  return CANONICAL_URL_ALIASES.some((alias) => {
    try {
      return normalizeCanonicalUrl(alias) === normalized;
    } catch {
      return false;
    }
  });
}

export const config = {
  name: 'soroban-defi',
  description: 'Soroban DeFi template with liquidity pool, yield farm and token swap contracts',
  contracts: {
    liquidityPool: 'liquidity_pool',
    yieldFarm: 'yield_farm',
    tokenSwap: 'token_swap',
  } as ContractAddresses,
  canonicalUrl: CANONICAL_URL,
  canonicalUrlAliases: CANONICAL_URL_ALIASES,
} as const;

export type SorobanDefiConfig = typeof config;

export const canonicalUrlMetadata: CanonicalUrlMetadata = {
  url: CANONICAL_URL,
  aliases: CANONICAL_URL_ALIASES,
};
