import { describe, expect, it } from 'vitest';
import * as Types from '../src';

describe('@craft/types shared compatibility', () => {
  it('exports the public types used across package boundaries', () => {
    const config: Types.CustomizationConfig = {
      branding: {
        appName: 'Craft',
        primaryColor: '#111111',
        secondaryColor: '#eeeeee',
        fontFamily: 'system-ui',
      },
      features: {
        enableCharts: true,
        enableTransactionHistory: true,
        enableAnalytics: false,
        enableNotifications: false,
      },
      stellar: {
        network: 'testnet',
        horizonUrl: 'https://horizon-testnet.stellar.org',
      },
    };
    const network: Types.StellarNetworkConfig = {
      network: 'mainnet',
      horizonUrl: 'https://horizon.stellar.org',
      networkPassphrase: 'Public Global Stellar Network ; September 2015',
    };

    expect(config.stellar.network).toBe('testnet');
    expect(network.network).toBe('mainnet');
  });

  it('preserves asset code validation rules across the shared entry point', () => {
    expect(() => Types.assertValidStellarAssetCode('credit_alphanum4', 'USD')).not.toThrow();
    expect(() => Types.assertValidStellarAssetCode('credit_alphanum4', 'USDC')).not.toThrow();
    expect(() => Types.assertValidStellarAssetCode('credit_alphanum4', 'USDCX')).toThrow();
    expect(() => Types.assertValidStellarAssetCode('credit_alphanum12', 'ABCDE')).not.toThrow();
    expect(() => Types.assertValidStellarAssetCode('credit_alphanum12', 'USD')).toThrow();
    expect(() => Types.assertValidStellarAssetCode('native', '')).not.toThrow();
  });
});
