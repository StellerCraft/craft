import { describe, expect, it } from 'vitest';
import { Networks } from 'stellar-sdk';
import {
  getNetworkConfig,
  HORIZON_URLS,
  NETWORK_PASSPHRASES,
  SOROBAN_RPC_URLS,
} from './config';

describe('Stellar network configuration matrix', () => {
  it.each([
    ['testnet', Networks.TESTNET, HORIZON_URLS.testnet, SOROBAN_RPC_URLS.testnet],
    ['mainnet', Networks.PUBLIC, HORIZON_URLS.mainnet, SOROBAN_RPC_URLS.mainnet],
  ] as const)('%s resolves a coherent endpoint and passphrase set', (network, passphrase, horizon, rpc) => {
    expect(getNetworkConfig(network)).toEqual({
      network,
      networkPassphrase: passphrase,
      horizonUrl: horizon,
      sorobanRpcUrl: rpc,
    });
    expect(NETWORK_PASSPHRASES[network]).toBe(passphrase);
  });

  it('keeps endpoint values distinct between public and test networks', () => {
    expect(HORIZON_URLS.mainnet).not.toBe(HORIZON_URLS.testnet);
    expect(SOROBAN_RPC_URLS.mainnet).not.toBe(SOROBAN_RPC_URLS.testnet);
    expect(NETWORK_PASSPHRASES.mainnet).not.toBe(NETWORK_PASSPHRASES.testnet);
  });
});
