import { describe, expect, it } from "vitest";
import config, { resolveStellarNetworkConfig } from "../soroban-defi/src/lib/config";

describe("soroban-defi Soroban RPC URL override", () => {
  const TESTNET_RPC = "https://soroban-testnet.stellar.org";
  const MAINNET_RPC = "https://soroban-rpc.stellar.org";

  it("uses the documented NEXT_PUBLIC_SOROBAN_RPC_URL override", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_STELLAR_NETWORK: "testnet",
      NEXT_PUBLIC_SOROBAN_RPC_URL: "https://rpc.example.com",
    });
    expect(resolved.sorobanRpcUrl).toBe("https://rpc.example.com");
  });

  it("uses the documented NEXT_PUBLIC_HORIZON_URL override", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_HORIZON_URL: "https://horizon.example.com",
    });
    expect(resolved.horizonUrl).toBe("https://horizon.example.com");
  });

  it("uses the documented NEXT_PUBLIC_NETWORK_PASSPHRASE override", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_NETWORK_PASSPHRASE: "Custom Passphrase",
    });
    expect(resolved.networkPassphrase).toBe("Custom Passphrase");
  });

  it("still honours the legacy NEXT_PUBLIC_STELLAR_* names", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_STELLAR_SOROBAN_RPC_URL: "https://legacy-rpc.example.com",
      NEXT_PUBLIC_STELLAR_HORIZON_URL: "https://legacy-horizon.example.com",
      NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE: "Legacy Passphrase",
    });
    expect(resolved.sorobanRpcUrl).toBe("https://legacy-rpc.example.com");
    expect(resolved.horizonUrl).toBe("https://legacy-horizon.example.com");
    expect(resolved.networkPassphrase).toBe("Legacy Passphrase");
  });

  it("prefers the documented name over the legacy name", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_SOROBAN_RPC_URL: "https://new.example.com",
      NEXT_PUBLIC_STELLAR_SOROBAN_RPC_URL: "https://legacy.example.com",
    });
    expect(resolved.sorobanRpcUrl).toBe("https://new.example.com");
  });

  it("falls back to the network default when the override is empty or whitespace", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_STELLAR_NETWORK: "testnet",
      NEXT_PUBLIC_SOROBAN_RPC_URL: "",
      NEXT_PUBLIC_HORIZON_URL: "   ",
    });
    expect(resolved.sorobanRpcUrl).toBe(TESTNET_RPC);
    expect(resolved.horizonUrl).toBe("https://horizon-testnet.stellar.org");
  });

  it("ignores malformed or non-HTTP(S) overrides and uses the network default", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_STELLAR_NETWORK: "mainnet",
      NEXT_PUBLIC_SOROBAN_RPC_URL: "not a url",
      NEXT_PUBLIC_HORIZON_URL: "javascript:alert(1)",
    });
    expect(resolved.sorobanRpcUrl).toBe(MAINNET_RPC);
    expect(resolved.horizonUrl).toBe("https://horizon.stellar.org");
  });

  it("trims surrounding whitespace from a valid override", () => {
    const resolved = resolveStellarNetworkConfig({
      NEXT_PUBLIC_SOROBAN_RPC_URL: "  https://rpc.example.com  ",
    });
    expect(resolved.sorobanRpcUrl).toBe("https://rpc.example.com");
  });

  it("keeps network-specific defaults when no override is set", () => {
    const resolved = resolveStellarNetworkConfig({ NEXT_PUBLIC_STELLAR_NETWORK: "mainnet" });
    expect(resolved.network).toBe("mainnet");
    expect(resolved.sorobanRpcUrl).toBe(MAINNET_RPC);
  });
});

describe("soroban-defi config", () => {
  it("exposes the expected top-level keys", () => {
    expect(config).toHaveProperty("branding");
    expect(config).toHaveProperty("stellar");
    expect(config).toHaveProperty("contracts");
  });

  it("exposes contracts as an object", () => {
    expect(config.contracts).toBeTypeOf("object");
    expect(config.contracts).not.toBeNull();
    expect(Array.isArray(config.contracts)).toBe(false);
  });
});
