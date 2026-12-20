/** Regression coverage for deployment inputs represented by the Soroban migration API. */
import { describe, expect, it } from 'vitest';
import { Keypair } from 'stellar-sdk';
import { migrateSorobanContract } from './soroban-migration';
import { HORIZON_URLS, NETWORK_PASSPHRASES, SOROBAN_RPC_URLS } from './config';

const sourcePublicKey = Keypair.random().publicKey();
const wasmBinary = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
const mainnet = {
    network: 'mainnet' as const,
    horizonUrl: HORIZON_URLS.mainnet,
    networkPassphrase: NETWORK_PASSPHRASES.mainnet,
    sorobanRpcUrl: SOROBAN_RPC_URLS.mainnet,
};

describe('Soroban deployment manifest inputs', () => {
    it('accepts a confirmed deployment with matching mainnet parameters', () => {
        const result = migrateSorobanContract({
            wasmBinary,
            sourcePublicKey,
            config: mainnet,
            confirm: true,
        });

        expect(result.ok).toBe(true);
        expect(result.error).toBeUndefined();
    });

    it('rejects a missing explicit deployment confirmation', () => {
        const result = migrateSorobanContract({
            wasmBinary,
            sourcePublicKey,
            config: mainnet,
            confirm: false,
        });

        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/confirm/i);
    });

    it('rejects a manifest mixing a mainnet target with testnet RPC details', () => {
        const result = migrateSorobanContract({
            wasmBinary,
            sourcePublicKey,
            config: { ...mainnet, sorobanRpcUrl: SOROBAN_RPC_URLS.testnet },
            confirm: true,
        });

        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/testnet|sorobanRpcUrl/i);
    });
});
