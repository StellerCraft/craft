import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { validateCustomizationConfig } from './validate';

describe('customization validation deterministic fuzz coverage', () => {
  it('rejects arbitrary malformed top-level values without throwing', () => {
    fc.assert(
      fc.property(fc.jsonValue(), value => {
        const result = validateCustomizationConfig(value as never);
        expect(result).toHaveProperty('valid');
        expect(result).toHaveProperty('errors');
        expect(typeof result.valid).toBe('boolean');
        expect(Array.isArray(result.errors)).toBe(true);
      }),
      { seed: 1663, numRuns: 500 }
    );
  });

  it('always rejects mismatched network and Horizon endpoint pairs', () => {
    const network = fc.constantFrom<'mainnet' | 'testnet'>('mainnet', 'testnet');
    fc.assert(
      fc.property(network, fc.jsonValue(), (selectedNetwork, arbitraryPayload) => {
        const base = arbitraryPayload && typeof arbitraryPayload === 'object' && !Array.isArray(arbitraryPayload)
          ? arbitraryPayload as Record<string, unknown>
          : {};
        const config = {
          ...base,
          branding: {
            appName: 'Fuzz', primaryColor: '#000000', secondaryColor: '#ffffff', fontFamily: 'sans-serif',
          },
          features: {
            enableCharts: true, enableTransactionHistory: true, enableAnalytics: false, enableNotifications: false,
          },
          stellar: {
            network: selectedNetwork,
            horizonUrl: selectedNetwork === 'mainnet'
              ? 'https://horizon-testnet.stellar.org'
              : 'https://horizon.stellar.org',
          },
        };
        const result = validateCustomizationConfig(config as never);
        expect(result.valid).toBe(false);
        expect(result.errors.some(error => error.code === 'HORIZON_NETWORK_MISMATCH')).toBe(true);
      }),
      { seed: 16631, numRuns: 250 }
    );
  });
});
