export interface StellarNetworkConfig {
  network: "testnet" | "mainnet";
  horizonUrl: string;
  networkPassphrase: string;
}

const NETWORK_CONFIGS: Record<"testnet" | "mainnet", StellarNetworkConfig> = {
  testnet: {
    network: "testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
  },
  mainnet: {
    network: "mainnet",
    horizonUrl: "https://horizon.stellar.org",
    networkPassphrase: "Public Global Stellar Network ; September 2015",
  },
};

const NETWORK_ALIASES: Record<string, "testnet" | "mainnet"> = {
  testnet: "testnet",
  test: "testnet",
  mainnet: "mainnet",
  public: "mainnet",
};

/**
 * Normalize and strictly validate a Stellar network name.
 *
 * Returns `undefined` for empty, malformed, or unrecognized values so callers
 * can decide whether to fall back to the default network or surface an error.
 */
export function normalizeStellarNetwork(
  network: string | undefined,
): "testnet" | "mainnet" | undefined {
  if (typeof network !== "string") {
    return undefined;
  }
  const normalized = network.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }
  return NETWORK_ALIASES[normalized];
}

/**
 * Validate an HTTPS Horizon endpoint override.
 *
 * Rejects non-HTTPS URLs, malformed URLs, and URLs containing embedded
 * credentials so secrets are never propagated through configuration. Returns
 * `undefined` when the override is absent or invalid.
 */
export function validateHorizonUrlOverride(
  override: string | undefined,
): string | undefined {
  if (typeof override !== "string") {
    return undefined;
  }
  const trimmed = override.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return undefined;
  }
  if (parsed.hostname.length === 0) {
    return undefined;
  }
  return parsed.toString();
}

/**
 * Resolve the Stellar network configuration for the given network name.
 *
 * Inlined locally so the generated template has no dependency on the
 * private `@craft/stellar` workspace package.
 *
 * Empty or malformed network values fall back deterministically to testnet.
 * An optional HTTPS Horizon URL override is applied only when valid.
 */
export function resolveStellarNetworkConfig(
  network: string | undefined = process.env.NEXT_PUBLIC_STELLAR_NETWORK,
  horizonUrlOverride: string | undefined = process.env
    .NEXT_PUBLIC_STELLAR_HORIZON_URL,
): StellarNetworkConfig {
  const resolvedNetwork = normalizeStellarNetwork(network) ?? "testnet";
  const baseConfig = NETWORK_CONFIGS[resolvedNetwork];
  const validatedOverride = validateHorizonUrlOverride(horizonUrlOverride);
  if (!validatedOverride) {
    return baseConfig;
  }
  return {
    ...baseConfig,
    horizonUrl: validatedOverride,
  };
}