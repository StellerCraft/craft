export interface ContractAddresses {
  liquidityPool?: string;
  yieldFarm?: string;
  tokenSwap?: string;
  [key: string]: string | undefined;
}

export interface SorobanDefiConfig {
  network: string;
  contracts: ContractAddresses;
  canonicalUrl?: string;
  [key: string]: unknown;
}

/**
 * Default canonical URL for the Soroban DeFi starter template documentation.
 * Used as a safe fallback when no explicit canonical URL is configured.
 */
export const DEFAULT_CANONICAL_URL = 'https://github.com/stellar/soroban-defi-template';

/**
 * Normalizes a candidate canonical URL.
 *
 * Returns the trimmed URL when it is a valid absolute http(s) URL, otherwise
 * falls back to {@link DEFAULT_CANONICAL_URL}. Never throws.
 */
export function resolveCanonicalUrl(candidate?: unknown): string {
  if (typeof candidate !== 'string') {
    return DEFAULT_CANONICAL_URL;
  }

  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return DEFAULT_CANONICAL_URL;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_CANONICAL_URL;
    }
    return parsed.toString();
  } catch {
    return DEFAULT_CANONICAL_URL;
  }
}

export const sorobanDefiConfig = {
  network: 'testnet',
  // Example:
  // contracts: {
  //   liquidityPool: 'C...',
  //   yieldFarm: 'C...',
  //   tokenSwap: 'C...',
  // },
  contracts: {} as ContractAddresses,
  canonicalUrl: DEFAULT_CANONICAL_URL,
} as const;

/**
 * Returns a copy of the Soroban DeFi config with a validated canonical URL.
 * Invalid or missing canonical URLs fall back to {@link DEFAULT_CANONICAL_URL}.
 */
export function getSorobanDefiConfig(
  overrides: Partial<SorobanDefiConfig> = {},
): SorobanDefiConfig {
  return {
    ...sorobanDefiConfig,
    ...overrides,
    contracts: {
      ...sorobanDefiConfig.contracts,
      ...(overrides.contracts ?? {}),
    },
    canonicalUrl: resolveCanonicalUrl(
      overrides.canonicalUrl ?? sorobanDefiConfig.canonicalUrl,
    ),
  };
}