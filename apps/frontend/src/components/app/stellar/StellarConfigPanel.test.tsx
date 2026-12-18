import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import React from 'react';
import { StellarConfigPanel } from './StellarConfigPanel';
import type { StellarConfigFormReturn } from './useStellarConfigForm';

function createMockForm(overrides: Partial<StellarConfigFormReturn> = {}): StellarConfigFormReturn {
    return {
        state: {
            network: 'testnet',
            horizonUrl: 'https://horizon-testnet.stellar.org',
            sorobanRpcUrl: '',
            assetPairs: [],
            contractAddresses: {},
        },
        errors: new Map(),
        isDirty: false,
        setField: vi.fn(),
        setAssetPairs: vi.fn(),
        setContractAddress: vi.fn(),
        removeContractAddress: vi.fn(),
        validate: vi.fn(() => []),
        reset: vi.fn(),
        ...overrides,
    };
}

describe('StellarConfigPanel - Connection Status Re-validation', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('renders initial connected status badge', async () => {
        const getConnectionStatus = vi.fn().mockResolvedValue({ stellar: true });

        render(
            <StellarConfigPanel
                form={createMockForm()}
                onSubmit={vi.fn()}
                getConnectionStatus={getConnectionStatus}
                initialConnected={true}
            />,
        );

        await act(async () => {
            await Promise.resolve();
        });

        const badge = screen.getByTestId('stellar-connection-badge');
        expect(badge.getAttribute('data-status')).toBe('connected');
        expect(badge.textContent).toBe('connected');
    });

    it('re-fetches connection status on window focus after an out-of-band disconnect and updates badge', async () => {
        let isConnectedServerSide = true;
        const getConnectionStatus = vi.fn().mockImplementation(async () => ({
            stellar: isConnectedServerSide,
        }));

        render(
            <StellarConfigPanel
                form={createMockForm()}
                onSubmit={vi.fn()}
                getConnectionStatus={getConnectionStatus}
                initialConnected={true}
                debounceDelayMs={100}
            />,
        );

        await act(async () => {
            await Promise.resolve();
        });

        const badge = screen.getByTestId('stellar-connection-badge');
        expect(badge.getAttribute('data-status')).toBe('connected');

        // Simulate out-of-band disconnect (e.g. extension revokes access or another tab disconnects)
        isConnectedServerSide = false;

        // Simulate window focus event
        act(() => {
            window.dispatchEvent(new Event('focus'));
        });

        // Fast-forward debounce timer
        await act(async () => {
            vi.advanceTimersByTime(150);
            await Promise.resolve();
        });

        expect(getConnectionStatus).toHaveBeenCalledTimes(2);
        expect(badge.getAttribute('data-status')).toBe('disconnected');
        expect(badge.textContent).toBe('disconnected');
    });

    it('re-fetches connection status on document visibilitychange when tab becomes visible', async () => {
        let isConnectedServerSide = true;
        const getConnectionStatus = vi.fn().mockImplementation(async () => ({
            stellar: isConnectedServerSide,
        }));

        render(
            <StellarConfigPanel
                form={createMockForm()}
                onSubmit={vi.fn()}
                getConnectionStatus={getConnectionStatus}
                initialConnected={true}
                debounceDelayMs={100}
            />,
        );

        await act(async () => {
            await Promise.resolve();
        });

        isConnectedServerSide = false;

        Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
        });

        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });

        await act(async () => {
            vi.advanceTimersByTime(150);
            await Promise.resolve();
        });

        const badge = screen.getByTestId('stellar-connection-badge');
        expect(badge.getAttribute('data-status')).toBe('disconnected');
    });

    it('debounces rapid focus events to avoid redundant requests', async () => {
        const getConnectionStatus = vi.fn().mockResolvedValue({ stellar: true });

        render(
            <StellarConfigPanel
                form={createMockForm()}
                onSubmit={vi.fn()}
                getConnectionStatus={getConnectionStatus}
                debounceDelayMs={100}
            />,
        );

        await act(async () => {
            await Promise.resolve();
        });

        expect(getConnectionStatus).toHaveBeenCalledTimes(1);

        // Rapid focus events within debounce window
        act(() => {
            window.dispatchEvent(new Event('focus'));
            window.dispatchEvent(new Event('focus'));
            window.dispatchEvent(new Event('focus'));
        });

        await act(async () => {
            vi.advanceTimersByTime(50);
        });

        expect(getConnectionStatus).toHaveBeenCalledTimes(1);

        await act(async () => {
            vi.advanceTimersByTime(100);
            await Promise.resolve();
        });

        expect(getConnectionStatus).toHaveBeenCalledTimes(2);
    });
});

function renderPanel(form: StellarConfigFormReturn) {
    return render(
        <StellarConfigPanel
            form={form}
            onSubmit={vi.fn()}
            getConnectionStatus={vi.fn().mockResolvedValue({ stellar: true })}
            initialConnected={true}
        />,
    );
}

function describedByText(el: HTMLElement): string | null {
    const id = el.getAttribute('aria-describedby');
    return id ? document.getElementById(id)?.textContent ?? null : null;
}

describe('StellarConfigPanel - ARIA error associations', () => {
    const baseState = {
        network: 'testnet' as const,
        horizonUrl: 'https://horizon-testnet.stellar.org',
        sorobanRpcUrl: '',
        assetPairs: [],
        contractAddresses: {},
    };

    it('links network and asset field errors to their controls via aria-describedby', () => {
        const pair = {
            base: { code: '', issuer: '', type: 'credit_alphanum4' as const },
            counter: { code: 'USDC', issuer: 'bad', type: 'credit_alphanum4' as const },
        };
        const errors = new Map<string, string>([
            ['network', 'Pick a network'],
            ['assetPairs.0.base.code', 'Asset code is required'],
            ['assetPairs.0.counter.issuer', 'Invalid issuer'],
        ]);

        renderPanel(createMockForm({ state: { ...baseState, assetPairs: [pair] }, errors }));

        const radiogroup = screen.getByRole('radiogroup', { name: 'Stellar network' });
        expect(radiogroup.getAttribute('aria-invalid')).toBe('true');
        expect(describedByText(radiogroup)).toBe('Pick a network');

        const baseCode = document.getElementById('assetPairs.0.base-code') as HTMLInputElement;
        expect(baseCode.getAttribute('aria-invalid')).toBe('true');
        expect(describedByText(baseCode)).toBe('Asset code is required');
    });

    it('omits aria-describedby on fields without errors', () => {
        renderPanel(createMockForm({ state: { ...baseState, contractAddresses: { amm: 'CABC' } } }));

        expect(screen.getByRole('radiogroup', { name: 'Stellar network' }).hasAttribute('aria-describedby')).toBe(false);
        expect(screen.getByLabelText('Contract address for amm').hasAttribute('aria-describedby')).toBe(false);
    });

    it('links contract address errors to their inputs', () => {
        const errors = new Map<string, string>([['contractAddresses.amm', 'Invalid contract address']]);

        renderPanel(createMockForm({ state: { ...baseState, contractAddresses: { amm: 'CABC' } }, errors }));

        const input = screen.getByLabelText('Contract address for amm');
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect(describedByText(input)).toBe('Invalid contract address');
    });
});
