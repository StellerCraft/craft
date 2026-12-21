// @vitest-environment node
/**
 * Regression tests for validation in the generated payment-gateway
 * `src/lib/payment.ts` helper (issue #1638).
 *
 * The generated TypeScript is transpiled with esbuild and executed against a
 * mocked Stellar SDK so amount and memo validation, transaction construction,
 * and network failure behavior are exercised at runtime rather than only by
 * string matching.
 */

import { describe, it, expect, vi } from 'vitest';
import { transform } from 'esbuild';
import { CodeGeneratorService } from './code-generator.service';
import type { CustomizationConfig } from '@craft/types';

function makeConfig(): CustomizationConfig {
    return {
        branding: {
            appName: 'Pay App',
            primaryColor: '#000000',
            secondaryColor: '#ffffff',
            fontFamily: 'Inter',
        },
        features: {
            enableCharts: false,
            enableTransactionHistory: true,
            enableAnalytics: false,
            enableNotifications: false,
        },
        stellar: {
            network: 'testnet',
            horizonUrl: 'https://horizon-testnet.stellar.org',
        },
    };
}

async function loadGeneratedPayment(overrides: {
    loadAccount?: (publicKey: string) => Promise<unknown>;
    submitTransaction?: (tx: unknown) => Promise<unknown>;
} = {}) {
    const svc = new CodeGeneratorService();
    const result = svc.generate({
        templateId: 'payment-gateway',
        templateFamily: 'payment-gateway',
        customization: makeConfig(),
        outputPath: '/tmp/out',
    });
    const source = result.generatedFiles.find((f) => f.path === 'src/lib/payment.ts')?.content;
    if (!source) throw new Error('payment.ts not generated');

    const { code } = await transform(source, { loader: 'ts', format: 'cjs', target: 'node18' });

    const calls = {
        loadAccount: vi.fn(overrides.loadAccount ?? (async () => ({ sequence: '1' }))),
        submitTransaction: vi.fn(overrides.submitTransaction ?? (async () => ({ successful: true }))),
        addMemo: vi.fn(),
        addOperation: vi.fn(),
        setTimeout: vi.fn(),
        sign: vi.fn(),
    };

    class TransactionBuilder {
        addOperation(op: unknown) {
            calls.addOperation(op);
            return this;
        }
        setTimeout(seconds: number) {
            calls.setTimeout(seconds);
            return this;
        }
        addMemo(memo: unknown) {
            calls.addMemo(memo);
            return this;
        }
        build() {
            return { sign: calls.sign };
        }
    }

    const StellarSdk = {
        BASE_FEE: '100',
        Memo: {
            text: (value: string) => ({ type: 'text', value }),
        },
        Operation: {
            payment: (op: unknown) => ({ type: 'payment', ...(op as object) }),
        },
        TransactionBuilder,
    };

    const module = { exports: {} as Record<string, any> };
    const mockRequire = (id: string) => {
        if (id === 'stellar-sdk') return StellarSdk;
        if (id === './stellar') {
            return {
                server: {
                    loadAccount: calls.loadAccount,
                    submitTransaction: calls.submitTransaction,
                },
                networkPassphrase: 'Test SDF Network ; September 2015',
            };
        }
        throw new Error(`Unexpected import: ${id}`);
    };
    const run = new Function('require', 'module', 'exports', code);
    run(mockRequire, module, module.exports);

    return {
        mod: module.exports,
        calls,
        request: {
            destination: 'G' + 'A'.repeat(55),
            amount: '10.0000000',
            asset: { code: 'XLM' },
        },
        sourceKeypair: {
            publicKey: () => 'G' + 'B'.repeat(55),
        },
    };
}

describe('generated payment.ts validation', () => {
    it('preserves valid payment precision and accepts the maximum Stellar amount', async () => {
        for (const amount of ['0.0000001', '10.0000000', '922337203685.4775807']) {
            const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment();
            await mod.sendPayment(sourceKeypair, { ...request, amount });
            expect(calls.addOperation).toHaveBeenCalledWith({
                type: 'payment',
                destination: request.destination,
                asset: request.asset,
                amount,
            });
            expect(calls.submitTransaction).toHaveBeenCalledTimes(1);
        }
    });

    it('rejects invalid payment amounts before any network call', async () => {
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment();
        const invalidAmounts: Array<[unknown, string]> = [
            ['', 'Payment amount must be a non-empty string'],
            [' ', 'Payment amount must be a positive decimal'],
            ['0', 'Payment amount must be greater than zero'],
            ['0.0000000', 'Payment amount must be greater than zero'],
            ['-1', 'Payment amount must be a positive decimal'],
            ['+1', 'Payment amount must be a positive decimal'],
            ['1e-7', 'Payment amount must be a positive decimal'],
            ['.1', 'Payment amount must be a positive decimal'],
            ['1.', 'Payment amount must be a positive decimal'],
            ['1.00000001', 'Payment amount supports at most 7 decimal places'],
            ['922337203685.4775808', 'Payment amount exceeds the supported range'],
            ['922337203686', 'Payment amount exceeds the supported range'],
            [1, 'Payment amount must be a non-empty string'],
            [null, 'Payment amount must be a non-empty string'],
        ];
        for (const [amount, message] of invalidAmounts) {
            await expect(
                mod.sendPayment(sourceKeypair, { ...request, amount })
            ).rejects.toThrow(message);
        }
        expect(calls.loadAccount).not.toHaveBeenCalled();
        expect(calls.addOperation).not.toHaveBeenCalled();
        expect(calls.submitTransaction).not.toHaveBeenCalled();
    });

    it('attaches a valid text memo to the transaction', async () => {
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment();
        const response = await mod.sendPayment(sourceKeypair, { ...request, memo: 'invoice-42' });

        expect(response).toEqual({ successful: true });
        expect(calls.setTimeout).toHaveBeenCalledWith(30);
        expect(calls.addMemo).toHaveBeenCalledWith({ type: 'text', value: 'invoice-42' });
        expect(calls.submitTransaction).toHaveBeenCalledTimes(1);
        expect(calls.sign).toHaveBeenCalledTimes(1);
    });

    it('omits the memo when undefined or empty', async () => {
        for (const memo of [undefined, '']) {
            const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment();
            await mod.sendPayment(sourceKeypair, { ...request, memo });
            expect(calls.addMemo).not.toHaveBeenCalled();
            expect(calls.submitTransaction).toHaveBeenCalledTimes(1);
        }
    });

    it('accepts memos at the 28-byte UTF-8 limit', async () => {
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment();
        const ascii = 'a'.repeat(28);
        await mod.sendPayment(sourceKeypair, { ...request, memo: ascii });
        expect(calls.addMemo).toHaveBeenLastCalledWith({ type: 'text', value: ascii });

        const multibyte = 'é'.repeat(14); // 28 UTF-8 bytes, 14 chars
        await mod.sendPayment(sourceKeypair, { ...request, memo: multibyte });
        expect(calls.addMemo).toHaveBeenLastCalledWith({ type: 'text', value: multibyte });
    });

    it('rejects non-string memos before any network call', async () => {
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment();
        for (const memo of [123, {}, ['x'], null, true]) {
            await expect(
                mod.sendPayment(sourceKeypair, { ...request, memo })
            ).rejects.toThrow('Memo must be a string');
        }
        expect(calls.loadAccount).not.toHaveBeenCalled();
        expect(calls.submitTransaction).not.toHaveBeenCalled();
    });

    it('rejects memos over 28 UTF-8 bytes before any network call', async () => {
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment();
        for (const memo of ['a'.repeat(29), 'é'.repeat(15), '😀'.repeat(8)]) {
            await expect(
                mod.sendPayment(sourceKeypair, { ...request, memo })
            ).rejects.toThrow('Memo must be at most 28 UTF-8 bytes');
        }
        expect(calls.loadAccount).not.toHaveBeenCalled();
        expect(calls.submitTransaction).not.toHaveBeenCalled();
    });

    it('propagates denied submissions without retrying', async () => {
        const denied = Object.assign(new Error('Request failed with status code 403'), {
            response: { status: 403 },
        });
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment({
            submitTransaction: async () => {
                throw denied;
            },
        });

        await expect(
            mod.sendPayment(sourceKeypair, { ...request, memo: 'invoice-1' })
        ).rejects.toThrow('403');
        expect(calls.submitTransaction).toHaveBeenCalledTimes(1);
        expect(calls.addMemo).toHaveBeenCalledWith({ type: 'text', value: 'invoice-1' });
    });

    it('propagates loadAccount timeouts', async () => {
        const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError', code: 'ETIMEDOUT' });
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment({
            loadAccount: async () => {
                throw timeout;
            },
        });

        await expect(
            mod.sendPayment(sourceKeypair, { ...request, memo: 'invoice-1' })
        ).rejects.toThrow('timeout');
        expect(calls.submitTransaction).not.toHaveBeenCalled();
    });

    it('supports caller-driven retry with the same memo', async () => {
        let attempts = 0;
        const { mod, calls, request, sourceKeypair } = await loadGeneratedPayment({
            submitTransaction: async () => {
                attempts += 1;
                if (attempts === 1) {
                    throw Object.assign(new Error('service unavailable'), { response: { status: 503 } });
                }
                return { successful: true };
            },
        });

        await expect(
            mod.sendPayment(sourceKeypair, { ...request, memo: 'retry-me' })
        ).rejects.toThrow('service unavailable');

        await expect(
            mod.sendPayment(sourceKeypair, { ...request, memo: 'retry-me' })
        ).resolves.toEqual({ successful: true });

        expect(calls.submitTransaction).toHaveBeenCalledTimes(2);
        expect(calls.addMemo).toHaveBeenCalledTimes(2);
        expect(calls.addMemo).toHaveBeenNthCalledWith(1, { type: 'text', value: 'retry-me' });
        expect(calls.addMemo).toHaveBeenNthCalledWith(2, { type: 'text', value: 'retry-me' });
    });
});
