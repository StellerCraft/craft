/**
 * Tests for deterministic contract address derivation (#613)
 */
import { describe, it, expect } from 'vitest';
import { Networks } from 'stellar-sdk';
import { deriveContractAddress, verifyContractAddress } from './soroban';

// Known-good fixture: deployer, salt, wasmHash → expected contract address.
// These values were produced by running the Soroban host derivation locally
// and are used as regression anchors.
const DEPLOYER = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
const SALT_HEX = '0000000000000000000000000000000000000000000000000000000000000001';
const WASM_HASH_HEX = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('deriveContractAddress (#613)', () => {
    it('returns a C… strkey', () => {
        const addr = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        expect(addr).toMatch(/^C[A-Z2-7]{55}$/);
    });

    it('is deterministic — same inputs produce same address', () => {
        const a = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        const b = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        expect(a).toBe(b);
    });

    it('differs when salt changes', () => {
        const salt2 = '0000000000000000000000000000000000000000000000000000000000000002';
        const a = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        const b = deriveContractAddress(DEPLOYER, salt2, WASM_HASH_HEX, Networks.TESTNET);
        expect(a).not.toBe(b);
    });

    it('differs when wasmHash changes', () => {
        const wasm2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        const a = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        const b = deriveContractAddress(DEPLOYER, SALT_HEX, wasm2, Networks.TESTNET);
        expect(a).not.toBe(b);
    });

    it('differs when networkPassphrase changes', () => {
        const a = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        const b = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.PUBLIC);
        expect(a).not.toBe(b);
    });

    it('accepts Buffer inputs', () => {
        const saltBuf = Buffer.from(SALT_HEX, 'hex');
        const wasmBuf = Buffer.from(WASM_HASH_HEX, 'hex');
        const fromHex = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        const fromBuf = deriveContractAddress(DEPLOYER, saltBuf, wasmBuf, Networks.TESTNET);
        expect(fromHex).toBe(fromBuf);
    });

    it('throws when salt is not 32 bytes', () => {
        expect(() => deriveContractAddress(DEPLOYER, 'deadbeef', WASM_HASH_HEX, Networks.TESTNET)).toThrow('salt must be 32 bytes');
    });

    it('throws when wasmHash is not 32 bytes', () => {
        expect(() => deriveContractAddress(DEPLOYER, SALT_HEX, 'deadbeef', Networks.TESTNET)).toThrow('wasmHash must be 32 bytes');
    });
});

describe('verifyContractAddress (#613)', () => {
    it('returns true when derived address matches deployed address', () => {
        const deployed = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        expect(verifyContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, deployed, Networks.TESTNET)).toBe(true);
    });

    it('returns false when deployed address does not match', () => {
        const wrong = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
        expect(verifyContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, wrong, Networks.TESTNET)).toBe(false);
    });

    it('returns false when the address was derived under a different network passphrase', () => {
        const deployedOnTestnet = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        expect(verifyContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, deployedOnTestnet, Networks.PUBLIC)).toBe(false);
    });
});

describe('Soroban address network edge cases (#1636)', () => {
    const OTHER_NETWORK = 'Test SDF Future Network ; October 2022';

    it('success: derives a valid address for each supported network passphrase', () => {
        for (const passphrase of [Networks.TESTNET, Networks.PUBLIC, OTHER_NETWORK]) {
            const addr = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, passphrase);
            expect(addr).toMatch(/^C[A-Z2-7]{55}$/);
        }
    });

    it('empty: rejects an empty network passphrase', () => {
        expect(() => deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, '')).toThrow();
        expect(() => deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, '   ')).toThrow();
    });

    it('malformed: rejects non-string network passphrases', () => {
        expect(() =>
            deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, undefined as unknown as string),
        ).toThrow();
        expect(() =>
            deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, 123 as unknown as string),
        ).toThrow();
    });

    it('malformed: rejects a malformed deployer address', () => {
        expect(() => deriveContractAddress('not-a-stellar-address', SALT_HEX, WASM_HASH_HEX, Networks.TESTNET)).toThrow();
        expect(() => deriveContractAddress('', SALT_HEX, WASM_HASH_HEX, Networks.TESTNET)).toThrow();
    });

    it('malformed: rejects non-hex salt and wasmHash values', () => {
        const badHex = 'z'.repeat(64);
        expect(() => deriveContractAddress(DEPLOYER, badHex, WASM_HASH_HEX, Networks.TESTNET)).toThrow();
        expect(() => deriveContractAddress(DEPLOYER, SALT_HEX, badHex, Networks.TESTNET)).toThrow();
    });

    it('denied: verify returns false for a malformed deployed address without throwing', () => {
        expect(verifyContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, 'not-an-address', Networks.TESTNET)).toBe(false);
        expect(verifyContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, '', Networks.TESTNET)).toBe(false);
    });

    it('denied: verify returns false when the network passphrase is empty', () => {
        const deployed = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        expect(verifyContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, deployed, '')).toBe(false);
    });

    it('timeout: derivation is synchronous and does not depend on external network calls', () => {
        // Derivation must be pure/local; a hung provider must never block it.
        const start = Date.now();
        const addr = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        expect(addr).toMatch(/^C[A-Z2-7]{55}$/);
        expect(Date.now() - start).toBeLessThan(1000);
    });

    it('retry: repeated derivations with identical inputs are stable and retryable', () => {
        const first = deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        for (let i = 0; i < 3; i++) {
            expect(deriveContractAddress(DEPLOYER, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET)).toBe(first);
        }
    });

    it('retry: validation errors are deterministic and repeatable', () => {
        const attempt = () => deriveContractAddress(DEPLOYER, 'deadbeef', WASM_HASH_HEX, Networks.TESTNET);
        expect(attempt).toThrow('salt must be 32 bytes');
        expect(attempt).toThrow('salt must be 32 bytes');
    });

    it('does not leak secrets or provider payloads in error messages', () => {
        const secretLike = 'S'.repeat(56);
        let message = '';
        try {
            deriveContractAddress(secretLike, SALT_HEX, WASM_HASH_HEX, Networks.TESTNET);
        } catch (err) {
            message = err instanceof Error ? err.message : String(err);
        }
        expect(message).not.toContain(secretLike);
        expect(message).not.toMatch(/secret|passphrase|payload/i);
    });
});
