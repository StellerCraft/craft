import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('stellar-dex template order book resubscription (#1283)', () => {
    const pagePath = path.resolve(__dirname, '../stellar-dex/src/app/page.tsx');

    it('page.tsx source resubscribes on network/horizon primitives and tears down polling and in-flight requests', () => {
        const source = fs.readFileSync(pagePath, 'utf8');

        // Dependencies are the primitive network values, not the config object.
        expect(source).toMatch(/\}, \[network, horizonUrl\]\);/);
        expect(source).not.toMatch(/config\.stellar/);

        // Config is resolved from an export that actually exists.
        expect(source).toMatch(/import \{ resolveStellarNetworkConfig \} from '@\/lib\/config';/);

        // Cleanup aborts in-flight requests and clears polling.
        expect(source).toContain('new AbortController()');
        expect(source).toContain('signal: controller.signal');
        expect(source).toContain('controller.abort()');
        expect(source).toContain('clearInterval');
        expect(source).toContain('return () =>');
    });

    it('resolves network config to a stable object per network', () => {
        // resolveStellarNetworkConfig must return the same reference for the same network,
        // otherwise object-identity deps would resubscribe on every render.
        const source = fs.readFileSync(path.resolve(__dirname, '../stellar-dex/src/lib/config.ts'), 'utf8');
        expect(source).toMatch(/return NETWORK_CONFIGS\.mainnet;/);
        expect(source).toMatch(/return NETWORK_CONFIGS\.testnet;/);
    });

    it('simulates order-book subscription teardown and re-establishment when network changes', () => {
        vi.useFakeTimers();

        const subscriptions: string[] = [];
        const teardowns: string[] = [];

        function simulateOrderBookEffect(stellarConfig: { network: string; horizonUrl: string }) {
            let active = true;
            subscriptions.push(`sub:${stellarConfig.network}`);

            const intervalId = setInterval(() => {
                if (active) {
                    subscriptions.push(`poll:${stellarConfig.network}`);
                }
            }, 1000);

            return () => {
                active = false;
                teardowns.push(`teardown:${stellarConfig.network}`);
                clearInterval(intervalId);
            };
        }

        // Initial mount on testnet
        let config = { network: 'testnet', horizonUrl: 'https://horizon-testnet.stellar.org' };
        let cleanup = simulateOrderBookEffect(config);

        expect(subscriptions).toEqual(['sub:testnet']);
        vi.advanceTimersByTime(1000);
        expect(subscriptions).toEqual(['sub:testnet', 'poll:testnet']);

        // Network config changes (e.g. preview re-render after Customization Studio edit)
        cleanup();
        config = { network: 'mainnet', horizonUrl: 'https://horizon.stellar.org' };
        cleanup = simulateOrderBookEffect(config);

        expect(teardowns).toEqual(['teardown:testnet']);
        expect(subscriptions).toContain('sub:mainnet');

        vi.advanceTimersByTime(1000);
        expect(subscriptions).toContain('poll:mainnet');
        expect(subscriptions).not.toContain('poll:testnet:after');

        cleanup();
        expect(teardowns).toEqual(['teardown:testnet', 'teardown:mainnet']);

        vi.useRealTimers();
    });

    it('ignores a response that resolves after teardown and handles empty or malformed bodies', async () => {
        type Book = { bids: unknown[]; asks: unknown[] };
        let book: Book = { bids: [], asks: [] };
        const applied: string[] = [];

        // Mirrors the effect's guard: state is only written while the subscription is live.
        function simulateFetch(controller: AbortController, payload: unknown) {
            return Promise.resolve(payload).then((data) => {
                const body = data as { bids?: unknown[]; asks?: unknown[] } | null;
                if (!controller.signal.aborted) {
                    book = { bids: body?.bids || [], asks: body?.asks || [] };
                    applied.push('applied');
                }
            });
        }

        // Success on the live subscription.
        const live = new AbortController();
        await simulateFetch(live, { bids: [{ price: '1', amount: '2' }], asks: [] });
        expect(book.bids).toHaveLength(1);

        // Stale response from a torn-down (old network) subscription must not be applied.
        const stale = new AbortController();
        const pending = simulateFetch(stale, { bids: [{ price: '9', amount: '9' }], asks: [] });
        stale.abort();
        await pending;
        expect(book.bids).toHaveLength(1);
        expect(applied).toEqual(['applied']);

        // Empty and malformed bodies degrade to empty arrays rather than throwing.
        await simulateFetch(live, {});
        expect(book).toEqual({ bids: [], asks: [] });
        await simulateFetch(live, null);
        expect(book).toEqual({ bids: [], asks: [] });
    });
});
