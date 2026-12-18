import { describe, it, expect } from 'vitest';
import { STELLAR_NETWORKS, isStellarNetwork } from '../src/stellar';

describe('isStellarNetwork', () => {
  it('accepts the canonical supported networks', () => {
    expect(STELLAR_NETWORKS).toEqual(['mainnet', 'testnet']);
    expect(isStellarNetwork('mainnet')).toBe(true);
    expect(isStellarNetwork('testnet')).toBe(true);
  });

  it('rejects unsupported network identifiers', () => {
    expect(isStellarNetwork('futurenet')).toBe(false);
    expect(isStellarNetwork('public')).toBe(false);
    expect(isStellarNetwork('')).toBe(false);
  });

  it('rejects non-canonical casing and whitespace instead of normalising them', () => {
    expect(isStellarNetwork('MAINNET')).toBe(false);
    expect(isStellarNetwork(' testnet ')).toBe(false);
  });

  it('rejects non-string values (malformed input)', () => {
    expect(isStellarNetwork(undefined)).toBe(false);
    expect(isStellarNetwork(null)).toBe(false);
    expect(isStellarNetwork(1)).toBe(false);
    expect(isStellarNetwork(['mainnet'])).toBe(false);
    expect(isStellarNetwork({ toString: () => 'mainnet' })).toBe(false);
  });
});
