'use client';

import { useState, useEffect } from 'react';
import { resolveStellarNetworkConfig } from '@/lib/config';
import { safeColor } from './config';

interface OrderBookData {
    bids: Array<{ price: string; amount: string }>;
    asks: Array<{ price: string; amount: string }>;
}

const DEFAULT_SECONDARY_COLOR = '#8b5cf6';

export default function Home() {
    // Resolved config returns a stable module-level object per network, but the
    // effect depends on the primitive values so resubscription is driven only by
    // an actual network or Horizon endpoint change.
    const stellar = resolveStellarNetworkConfig(process.env.NEXT_PUBLIC_STELLAR_NETWORK);
    const { network, horizonUrl } = stellar;
    const appName = process.env.NEXT_PUBLIC_APP_NAME || 'Stellar DEX';
    const secondaryColor = safeColor(process.env.NEXT_PUBLIC_SECONDARY_COLOR, DEFAULT_SECONDARY_COLOR);

    const [orderBook, setOrderBook] = useState<OrderBookData>({ bids: [], asks: [] });
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        const controller = new AbortController();

        async function fetchOrderBook() {
            setLoading(true);
            try {
                const endpoint = horizonUrl.replace(/\/+$/, '');
                const res = await fetch(`${endpoint}/order_book?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=USDC&buying_asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`, {
                    signal: controller.signal,
                });
                if (res.ok) {
                    const data = await res.json();
                    if (!controller.signal.aborted) {
                        setOrderBook({ bids: data.bids || [], asks: data.asks || [] });
                    }
                }
            } catch (err) {
                // Ignore network errors and aborts in polling
            } finally {
                if (!controller.signal.aborted) {
                    setLoading(false);
                }
            }
        }

        // Drop the previous network's book so stale data is never shown under the new network.
        setOrderBook({ bids: [], asks: [] });
        fetchOrderBook();
        const intervalId = setInterval(fetchOrderBook, 10000);

        return () => {
            // Cancel in-flight requests from the old subscription and stop polling.
            controller.abort();
            clearInterval(intervalId);
        };
    }, [network, horizonUrl]);

    return (
        <main className="min-h-screen p-8">
            <div className="max-w-4xl mx-auto">
                <h1 className="text-4xl font-bold mb-4" style={{ color: 'var(--primary-color)' }}>
                    {appName}
                </h1>
                <p className="text-lg text-gray-600 mb-8">
                    Decentralized exchange powered by Stellar
                </p>

                <div className="bg-white rounded-lg shadow-lg p-6">
                    <h2 className="text-2xl font-semibold mb-4">Swap Tokens</h2>
                    <p className="text-gray-600">
                        Connect your wallet to start trading on the Stellar network.
                    </p>

                    <div className="mt-6 p-4 rounded" style={{ backgroundColor: secondaryColor + '20' }}>
                        <p className="text-sm" style={{ color: secondaryColor }}>
                            Network: <strong>{network}</strong>
                        </p>
                        <p className="text-sm" style={{ color: secondaryColor }}>
                            Horizon: <strong>{horizonUrl}</strong>
                        </p>
                    </div>

                    <div className="mt-6 p-4 border rounded" data-testid="order-book-component">
                        <h3 className="text-lg font-medium mb-2">Order Book ({network})</h3>
                        {loading && orderBook.bids.length === 0 && orderBook.asks.length === 0 ? (
                            <p className="text-sm text-gray-500">Loading order book...</p>
                        ) : (
                            <div className="text-sm">
                                <p>Bids: {orderBook.bids.length}</p>
                                <p>Asks: {orderBook.asks.length}</p>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </main>
    );
}
