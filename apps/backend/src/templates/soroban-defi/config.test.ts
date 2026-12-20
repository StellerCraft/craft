import { afterEach, describe, expect, it, vi } from 'vitest';
import config, { ContractAddresses } from './config';

const VALID_CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

describe('soroban-defi config', () => {
  it('exposes typed contract addresses', () => {
    const contracts: ContractAddresses = config.contracts;

    expect(contracts).toBeDefined();
    expect(typeof contracts).toBe('object');
  });

  it('accepts optional known contract address fields', () => {
    const contracts: ContractAddresses = {
      liquidityPool: VALID_CONTRACT,
      yieldFarm: VALID_CONTRACT,
      tokenSwap: VALID_CONTRACT,
    };

    expect(contracts.liquidityPool).toBeTypeOf('string');
    expect(contracts.yieldFarm).toBeTypeOf('string');
    expect(contracts.tokenSwap).toBeTypeOf('string');
  });

  it('supports an index signature for additional contract addresses', () => {
    const contracts: ContractAddresses = {
      customContract: VALID_CONTRACT,
    };

    expect(contracts.customContract).toBeTypeOf('string');
  });
});

describe('soroban-defi config network edge cases', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('resolves a valid network configuration deterministically', () => {
    const first = config.resolveNetwork('testnet');
    const second = config.resolveNetwork('testnet');

    expect(first).toEqual(second);
    expect(first.network).toBe('testnet');
    expect(first.networkPassphrase).toBe('Test SDF Network ; September 2015');
    expect(first.rpcUrl).toMatch(/^https?:\/\//);
  });

  it('supports mainnet as a valid network', () => {
    const resolved = config.resolveNetwork('mainnet');

    expect(resolved.network).toBe('mainnet');
    expect(resolved.networkPassphrase).toBe('Public Global Stellar Network ; September 2015');
  });

  it('rejects empty network input with a deterministic error', () => {
    expect(() => config.resolveNetwork('')).toThrowError(/network/i);
    expect(() => config.resolveNetwork('')).toThrowError(/network/i);
  });

  it('rejects whitespace-only network input', () => {
    expect(() => config.resolveNetwork('   ')).toThrowError(/network/i);
  });

  it('rejects malformed network values with a deterministic error', () => {
    const malformed = ['test-net!', 'main net', '../testnet', 'testnet?x=1'];

    for (const value of malformed) {
      expect(() => config.resolveNetwork(value)).toThrowError(/network/i);
    }
  });

  it('rejects unsupported network values without leaking provider payloads', () => {
    let message = '';
    try {
      config.resolveNetwork('unknown-network');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(/network/i);
    expect(message).not.toMatch(/https?:\/\//);
    expect(message).not.toMatch(/passphrase/i);
  });

  it('denies unauthorized network access when credentials are missing', () => {
    const result = config.authorizeNetworkAccess('testnet', { apiKey: '' });

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/unauthori[sz]ed|credential|api key/i);
  });

  it('allows authorized network access without echoing the credential', () => {
    const apiKey = ['test', 'api', 'key'].join('-');
    const result = config.authorizeNetworkAccess('testnet', { apiKey });

    expect(result.allowed).toBe(true);
    expect(JSON.stringify(result)).not.toContain(apiKey);
  });

  it('handles network timeouts deterministically', async () => {
    vi.useFakeTimers();

    const pending = config.checkNetworkHealth('testnet', { timeoutMs: 50 });
    vi.advanceTimersByTime(60);

    await expect(pending).rejects.toThrowError(/timed out|timeout/i);
  });

  it('retries transient network failures and succeeds', async () => {
    const attempts: number[] = [];
    const fetchImpl = vi.fn(async () => {
      attempts.push(attempts.length + 1);
      if (attempts.length < 3) {
        throw new Error('transient network failure');
      }
      return { ok: true, status: 200, json: async () => ({ status: 'healthy' }) };
    });

    const result = await config.checkNetworkHealth('testnet', {
      timeoutMs: 1000,
      maxRetries: 3,
      retryDelayMs: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.healthy).toBe(true);
    expect(attempts).toHaveLength(3);
  });

  it('stops retrying after maxRetries and returns a deterministic error', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('transient network failure');
    });

    await expect(
      config.checkNetworkHealth('testnet', {
        timeoutMs: 1000,
        maxRetries: 2,
        retryDelayMs: 1,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrowError(/network/i);

    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('does not log secrets or provider payloads on failure', async () => {
    const apiKey = ['test', 'api', 'key'].join('-');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => {
      throw new Error(`provider rejected request with key ${apiKey}`);
    });

    await expect(
      config.checkNetworkHealth('testnet', {
        timeoutMs: 1000,
        maxRetries: 0,
        retryDelayMs: 1,
        apiKey,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrowError(/network/i);

    const logged = [
      ...consoleError.mock.calls.flat(),
      ...consoleLog.mock.calls.flat(),
    ].map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)));

    for (const entry of logged) {
      expect(entry).not.toContain(apiKey);
    }
  });
});