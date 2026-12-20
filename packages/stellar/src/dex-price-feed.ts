/**
 * Stellar DEX Price Feed — Order Book Price Computation (Issue #091)
 *
 * Computes price metrics from Stellar Horizon DEX order book snapshots.
 * All functions are pure and stateless; no network calls are made here.
 *
 * ## Price metrics returned
 * - bestBid / bestAsk: top-of-book prices (highest bid, lowest ask)
 * - midPrice: arithmetic mean of bestBid and bestAsk
 * - spread: absolute difference (bestAsk − bestBid)
 * - spreadPercent: spread as a percentage of midPrice
 *
 * ## Edge-case handling
 * | Condition           | Behaviour                                       |
 * |---------------------|-------------------------------------------------|
 * | Empty order book    | midPrice, spread, spreadPercent all undefined   |
 * | Bids only           | bestAsk, midPrice, spread, spreadPercent undefined |
 * | Asks only           | bestBid, midPrice, spread, spreadPercent undefined |
 * | Crossed book        | midPrice computed, `crossed: true` flag set     |
 * | Malformed level     | Level skipped deterministically (see below)     |
 *
 * ## Precision handling (#1639)
 * Horizon reports prices and amounts as fixed-point decimal strings with up
 * to seven decimal places. Parsing them into IEEE-754 doubles and comparing
 * them directly loses precision (e.g. `0.1 + 0.2 !== 0.3`, or two distinct
 * seven-decimal prices collapsing to the same double). All price/amount
 * parsing, ordering, and arithmetic in this module is therefore performed on
 * scaled integers (`BigInt` at a fixed scale of {@link PRICE_SCALE_DECIMALS}
 * decimal places) and only converted to `number` at the public boundary.
 *
 * A level is considered malformed and skipped when its `price` or `amount`
 * string is not a finite, non-negative decimal with at most
 * {@link PRICE_SCALE_DECIMALS} fractional digits, or when its `price_r`
 * rational is present but inconsistent with the decimal price. Malformed
 * levels never throw and never poison the remaining levels.
 */

// ── Input types (mirror Horizon order book API) ───────────────────────────────

export interface OrderBookLevel {
    /** Price as a decimal string, e.g. "0.5000000" */
    price: string;
    /** Volume at this price level as a decimal string */
    amount: string;
    /** Rational representation { n, d } where price = n / d */
    price_r: { n: number; d: number };
}

export interface OrderBookSnapshot {
    /** Bids sorted descending by price (best bid first). */
    bids: OrderBookLevel[];
    /** Asks sorted ascending by price (best ask first). */
    asks: OrderBookLevel[];
}

// ── Output types ──────────────────────────────────────────────────────────────

export interface DexPriceResult {
    /** Highest bid price (undefined when no bids). */
    bestBid: number | undefined;
    /** Lowest ask price (undefined when no asks). */
    bestAsk: number | undefined;
    /**
     * Arithmetic mid-price = (bestBid + bestAsk) / 2.
     * Defined only when both sides are present.
     */
    midPrice: number | undefined;
    /**
     * Absolute spread = bestAsk − bestBid.
     * Defined only when both sides are present.
     */
    spread: number | undefined;
    /**
     * Spread as a percentage of midPrice.
     * Defined only when both sides are present and midPrice > 0.
     */
    spreadPercent: number | undefined;
    /** true when bestBid >= bestAsk (invalid/crossed market). */
    crossed: boolean;
    /** true when both bids and asks arrays are empty. */
    empty: boolean;
}

// ── Price tolerance ───────────────────────────────────────────────────────────

/**
 * Maximum relative deviation allowed when asserting price accuracy in tests.
 * Value of 1e-6 (1 part per million) covers floating-point rounding across
 * the seven decimal places used by Horizon's fixed-point format.
 */
export const PRICE_TOLERANCE = 1e-6;

// ── Fixed-precision arithmetic (#1639) ────────────────────────────────────────

/** Number of fractional decimal places supported by Horizon fixed-point values. */
export const PRICE_SCALE_DECIMALS = 7;

/** 10 ** PRICE_SCALE_DECIMALS as a BigInt scale factor. */
const SCALE = 10n ** BigInt(PRICE_SCALE_DECIMALS);

/** Matches a non-negative decimal string with at most PRICE_SCALE_DECIMALS fractional digits. */
const DECIMAL_PATTERN = /^\d+(?:\.\d{1,7})?$/;

/**
 * Parse a Horizon fixed-point decimal string into a scaled BigInt.
 * Returns `undefined` for malformed input (non-string, negative, scientific
 * notation, NaN/Infinity, or more than {@link PRICE_SCALE_DECIMALS} decimals).
 */
function parseScaledDecimal(value: unknown): bigint | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!DECIMAL_PATTERN.test(trimmed)) return undefined;

    const [whole, fraction = ''] = trimmed.split('.');
    const paddedFraction = fraction.padEnd(PRICE_SCALE_DECIMALS, '0');
    try {
        return BigInt(whole) * SCALE + BigInt(paddedFraction || '0');
    } catch {
        return undefined;
    }
}

/** Convert a scaled BigInt back to a JS number (only at the public boundary). */
function scaledToNumber(value: bigint): number {
    return Number(value) / Number(SCALE);
}

/**
 * Validate a single order book level and return its scaled price/amount.
 * A level is rejected when either field is malformed, when the amount is not
 * strictly positive, or when `price_r` is present but does not agree with the
 * decimal price (within one unit of the fixed-point scale).
 */
function parseLevel(level: OrderBookLevel | undefined | null): { price: bigint; amount: bigint } | undefined {
    if (!level || typeof level !== 'object') return undefined;

    const price = parseScaledDecimal(level.price);
    const amount = parseScaledDecimal(level.amount);
    if (price === undefined || amount === undefined) return undefined;
    if (price <= 0n || amount <= 0n) return undefined;

    const rational = level.price_r;
    if (rational !== undefined && rational !== null) {
        const { n, d } = rational;
        if (
            typeof n !== 'number' ||
            typeof d !== 'number' ||
            !Number.isInteger(n) ||
            !Number.isInteger(d) ||
            n <= 0 ||
            d <= 0
        ) {
            return undefined;
        }
        // Compare price against n/d using integer cross-multiplication:
        // |price * d - n * SCALE| <= d  (i.e. within one scaled unit).
        const lhs = price * BigInt(d);
        const rhs = BigInt(n) * SCALE;
        const diff = lhs >= rhs ? lhs - rhs : rhs - lhs;
        if (diff > BigInt(d)) return undefined;
    }

    return { price, amount };
}

/** Parse and validate all levels, dropping malformed entries deterministically. */
function parseLevels(levels: OrderBookLevel[] | undefined | null): Array<{ price: bigint; amount: bigint }> {
    if (!Array.isArray(levels)) return [];
    const parsed: Array<{ price: bigint; amount: bigint }> = [];
    for (const level of levels) {
        const p = parseLevel(level);
        if (p) parsed.push(p);
    }
    return parsed;
}

/** Return the top (best) scaled price from a list of levels, or undefined. */
function topScaledPrice(levels: Array<{ price: bigint; amount: bigint }>): bigint | undefined {
    return levels.length > 0 ? levels[0].price : undefined;
}

// ── Core computation ──────────────────────────────────────────────────────────

/**
 * Compute price metrics from a Stellar DEX order book snapshot.
 *
 * @param book - An order book snapshot (bids + asks arrays)
 * @returns Computed price metrics; fields that cannot be derived are `undefined`
 *
 * @example
 * ```typescript
 * const book = await server.orderbook(selling, buying).call();
 * const price = computeDexPrice(book);
 * if (!price.empty) {
 *   console.log('Mid price:', price.midPrice);
 * }
 * ```
 */
export function computeDexPrice(book: OrderBookSnapshot): DexPriceResult {
    const bids = parseLevels(book?.bids);
    const asks = parseLevels(book?.asks);

    const bestBidScaled = topScaledPrice(bids);
    const bestAskScaled = topScaledPrice(asks);

    const empty = bestBidScaled === undefined && bestAskScaled === undefined;
    const crossed =
        bestBidScaled !== undefined &&
        bestAskScaled !== undefined &&
        bestBidScaled >= bestAskScaled;

    const bestBid = bestBidScaled !== undefined ? scaledToNumber(bestBidScaled) : undefined;
    const bestAsk = bestAskScaled !== undefined ? scaledToNumber(bestAskScaled) : undefined;

    let midPrice: number | undefined;
    let spread: number | undefined;
    let spreadPercent: number | undefined;

    if (bestBidScaled !== undefined && bestAskScaled !== undefined) {
        // Compute mid/spread in scaled integer space to avoid float drift.
        const midScaled = (bestBidScaled + bestAskScaled) / 2n;
        const spreadScaled = bestAskScaled - bestBidScaled;

        midPrice = scaledToNumber(midScaled);
        spread = scaledToNumber(spreadScaled);
        spreadPercent =
            midScaled > 0n
                ? (Number(spreadScaled) / Number(midScaled)) * 100
                : undefined;
    }

    return { bestBid, bestAsk, midPrice, spread, spreadPercent, crossed, empty };
}

/**
 * Compute the volume-weighted average price (VWAP) for one side of the book
 * up to a given depth (in quote asset volume).
 *
 * @param levels - Sorted price levels (bids desc, asks asc)
 * @param maxVolume - Maximum base-asset volume to consume (unbounded when omitted)
 * @returns VWAP across consumed levels, or `undefined` when levels is empty
 */
export function computeVwap(levels: OrderBookLevel[], maxVolume?: number): number | undefined {
    const parsed = parseLevels(levels);
    if (parsed.length === 0) return undefined;

    // maxVolume is expressed in base-asset units; convert to scaled integer.
    // A non-finite, negative, or malformed limit is treated as unbounded.
    let limitScaled: bigint | undefined;
    if (maxVolume !== undefined) {
        if (typeof maxVolume !== 'number' || !Number.isFinite(maxVolume) || maxVolume < 0) {
            return undefined;
        }
        limitScaled = BigInt(Math.round(maxVolume * Number(SCALE)));
    }

    let weightedSum = 0n;
    let totalVolume = 0n;

    for (const { price, amount } of parsed) {
        let consumed = amount;
        if (limitScaled !== undefined) {
            const remaining = limitScaled - totalVolume;
            if (remaining <= 0n) break;
            consumed = amount < remaining ? amount : remaining;
        }

        // price and consumed are both scaled by SCALE; the product is scaled
        // by SCALE^2. Divide by SCALE once to keep the accumulator at SCALE.
        weightedSum += (price * consumed) / SCALE;
        totalVolume += consumed;
        if (limitScaled !== undefined && totalVolume >= limitScaled) break;
    }

    if (totalVolume <= 0n) return undefined;
    return Number(weightedSum) / Number(totalVolume);
}

/**
 * Assert that two prices are within `PRICE_TOLERANCE` relative error.
 * Useful in snapshot tests to account for floating-point rounding.
 */
export function assertPriceClose(actual: number, expected: number, tolerance = PRICE_TOLERANCE): void {
    if (!Number.isFinite(actual) || !Number.isFinite(expected)) {
        throw new Error('Price assertion failed: actual and expected must be finite numbers');
    }
    if (!Number.isFinite(tolerance) || tolerance < 0) {
        throw new Error('Price assertion failed: tolerance must be a non-negative finite number');
    }
    const relErr = Math.abs(actual - expected) / (Math.abs(expected) || 1);
    if (relErr > tolerance) {
        throw new Error(
            `Price assertion failed: actual=${actual}, expected=${expected}, relErr=${relErr.toExponential(3)}`,
        );
    }
}

// ── Multi-endpoint consistency verification (#781) ────────────────────────────

/** Maximum relative price divergence (%) allowed between two Horizon endpoints. */
export const CONSISTENCY_TOLERANCE_PERCENT = 1.0;

export interface SnapshotWithMeta {
    /** The order book snapshot from this endpoint. */
    snapshot: OrderBookSnapshot;
    /** Ledger sequence number at the time the snapshot was taken. */
    ledgerSequence: number;
}

export interface ConsistencyResult {
    /** true when the two endpoints agree within {@link CONSISTENCY_TOLERANCE_PERCENT}. */
    consistent: boolean;
    /** Percentage divergence between mid-prices; undefined when a mid-price cannot be computed. */
    divergencePercent: number | undefined;
    /** The snapshot to use: primary when consistent or when primary is more recent; otherwise secondary. */
    selectedSnapshot: OrderBookSnapshot;
    /** Human-readable explanation of why this snapshot was selected. */
    reason: string;
}

/**
 * Compare two order book snapshots from different Horizon endpoints and detect
 * stale data caused by network splits.
 *
 * Algorithm:
 * 1. Compute mid-price for each snapshot.
 * 2. Calculate relative divergence = |p1 − p2| / avg(p1, p2) × 100.
 * 3. If divergence ≤ {@link CONSISTENCY_TOLERANCE_PERCENT} (1%), return primary.
 * 4. Otherwise log a violation via `onViolation` and return the snapshot with
 *    the higher ledger sequence (more recent data wins).
 *
 * @param primary - Snapshot from the primary Horizon endpoint.
 * @param secondary - Snapshot from the secondary Horizon endpoint.
 * @param onViolation - Optional callback invoked with a description when
 *   divergence exceeds the tolerance (use for analytics / logging).
 */
export function verifyOrderBookConsistency(
    primary: SnapshotWithMeta,
    secondary: SnapshotWithMeta,
    onViolation?: (message: string) => void,
): ConsistencyResult {
    const primaryPrice = computeDexPrice(primary.snapshot);
    const secondaryPrice = computeDexPrice(secondary.snapshot);

    if (
        primaryPrice.midPrice === undefined ||
        secondaryPrice.midPrice === undefined ||
        !Number.isFinite(primaryPrice.midPrice) ||
        !Number.isFinite(secondaryPrice.midPrice)
    ) {
        return {
            consistent: true,
            divergencePercent: undefined,
            selectedSnapshot: primary.snapshot,
            reason: 'Cannot compute mid-price for one or both endpoints; defaulting to primary',
        };
    }

    const avg = (primaryPrice.midPrice + secondaryPrice.midPrice) / 2;
    const divergencePercent =
        avg > 0
            ? (Math.abs(primaryPrice.midPrice - secondaryPrice.midPrice) / avg) * 100
            : 0;

    if (divergencePercent <= CONSISTENCY_TOLERANCE_PERCENT) {
        return {
            consistent: true,
            divergencePercent,
            selectedSnapshot: primary.snapshot,
            reason: 'Endpoints within tolerance; using primary snapshot',
        };
    }

    const msg =
        `Order book consistency violation: ${divergencePercent.toFixed(4)}% divergence ` +
        `exceeds ${CONSISTENCY_TOLERANCE_PERCENT}% tolerance ` +
        `(primary ledger ${primary.ledgerSequence}, secondary ledger ${secondary.ledgerSequence})`;
    onViolation?.(msg);

    const useSecondary = secondary.ledgerSequence > primary.ledgerSequence;
    return {
        consistent: false,
        divergencePercent,
        selectedSnapshot: useSecondary ? secondary.snapshot : primary.snapshot,
        reason: useSecondary
            ? `Selected secondary (ledger ${secondary.ledgerSequence} > ${primary.ledgerSequence})`
            : `Selected primary (ledger ${primary.ledgerSequence} >= ${secondary.ledgerSequence})`,
    };
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function topPrice(levels: OrderBookLevel[]): number | undefined {
    const parsed = parseLevels(levels);
    const top = topScaledPrice(parsed);
    return top !== undefined ? scaledToNumber(top) : undefined;
}

// ---------------------------------------------------------------------------
// VWAP Outlier Detection (#791)
// ---------------------------------------------------------------------------

export interface VwapOutlierResult {
    /** VWAP across all order book levels on this side. */
    vwap: number | undefined;
    /** Best (top-of-book) price for this side. */
    bestPrice: number | undefined;
    /** Prices flagged as anomalous (> 3 σ from the mean). */
    outliers: number[];
    /** Whether any outlier was detected. */
    hasOutlier: boolean;
}

export interface EnrichedDexPriceResult extends DexPriceResult {
    /** VWAP and outlier info for the bid side. */
    bidAnalysis: VwapOutlierResult;
    /** VWAP and outlier info for the ask side. */
    askAnalysis: VwapOutlierResult;
}

/**
 * Detect outlier prices in a list of order book levels using a robust
 * median / median-absolute-deviation (MAD) statistic.
 *
 * Unlike a naive population mean/stdDev test, a single extreme value cannot
 * inflate the detection threshold and thereby mask its own detection
 * (the so-called "self-masking" flaw of the classical 3-sigma test).
 *
 * A price is classified as an outlier when
 *   |price − median| > 3 × (MAD / 0.6745)
 * where the 0.6745 factor makes the normalised MAD a consistent estimator of
 * the standard deviation for a Gaussian distribution (same scale as the
 * classical 3-sigma rule for well-behaved data).
 *
 * When MAD = 0 (i.e. more than half the values share the same price) but the
 * data is not all identical, the function falls back to the mean absolute
 * deviation (MAD_mean) as the spread estimator so that lone extreme values
 * are still correctly flagged in "majority-tie" distributions.
 *
 * @param levels - Order book price levels
 * @returns Array of outlier price values (empty when none detected)
 */
export function detectOutliers(levels: OrderBookLevel[]): number[] {
    // Parse prices into scaled integers so ordering and deviation math are exact.
    const prices: bigint[] = [];
    if (Array.isArray(levels)) {
        for (const level of levels) {
            const p = parseScaledDecimal(level?.price);
            if (p !== undefined && p > 0n) prices.push(p);
        }
    }

    if (prices.length < 2) return [];

    // Compute median
    const sorted = [...prices].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const mid = Math.floor(sorted.length / 2);
    const median =
        sorted.length % 2 === 1
            ? sorted[mid]
            : (sorted[mid - 1] + sorted[mid]) / 2n;

    // Compute MAD (median of absolute deviations from the median)
    const deviations = prices.map((p) => (p >= median ? p - median : median - p));
    const sortedDev = [...deviations].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const madMid = Math.floor(sortedDev.length / 2);
    const mad =
        sortedDev.length % 2 === 1
            ? sortedDev[madMid]
            : (sortedDev[madMid - 1] + sortedDev[madMid]) / 2n;

    // Normalise MAD to the same scale as a standard deviation (Gaussian assumption).
    // 0.6745 is represented as 6745 / 10000 to keep the arithmetic exact.
    let normalisedMad = (mad * 10000n) / 6745n;

    if (normalisedMad === 0n) {
        // MAD is zero when more than half the values share the same price.
        // Check whether all values are identical — if so, nothing is an outlier.
        if (sorted[0] === sorted[sorted.length - 1]) return [];

        // Fall back to the mean absolute deviation so lone extreme values are
        // still detected in majority-tie distributions (e.g. 20 × 1.0 + 1 × 10).
        const deviationSum = deviations.reduce((s, d) => s + d, 0n);
        const meanAbsDev = deviationSum / BigInt(deviations.length);
        normalisedMad = (meanAbsDev * 10000n) / 6745n;

        // If the fallback is still zero (can't happen given the all-equal check
        // above, but guard defensively), nothing is an outlier.
        if (normalisedMad === 0n) return [];
    }

    const threshold = 3n * normalisedMad;
    return prices
        .filter((p) => {
            const diff = p >= median ? p - median : median - p;
            return diff > threshold;
        })
        .map(scaledToNumber);
}

/**
 * Analyse one side of the order book: compute VWAP and detect outliers.
 */
function analyseSide(levels: OrderBookLevel[]): VwapOutlierResult {
    const vwap = computeVwap(levels);
    const bestPrice = topPrice(levels);
    const outliers = detectOutliers(levels);
    return { vwap, bestPrice, outliers, hasOutlier: outliers.length > 0 };
}

/**
 * Compute enriched price metrics including per-side VWAP and outlier detection.
 *
 * @param book - Order book snapshot
 * @returns Base `DexPriceResult` fields plus `bidAnalysis` and `askAnalysis`
 */
export function computeEnrichedDexPrice(book: OrderBookSnapshot): EnrichedDexPriceResult {
    return {
        ...computeDexPrice(book),
        bidAnalysis: analyseSide(book.bids),
        askAnalysis: analyseSide(book.asks),
    };
}

// ---------------------------------------------------------------------------
// Ledger-close triggered price feed (#791)
// ---------------------------------------------------------------------------

export type PriceFeedUpdateHandler = (result: EnrichedDexPriceResult) => void;

export interface LedgerEvent {
    sequence: number;
}

export interface LedgerEventEmitter {
    on(event: 'ledger', handler: (ledger: LedgerEvent) => void): void;
    off(event: 'ledger', handler: (ledger: LedgerEvent) => void): void;
}

export interface OrderBookFetcher {
    fetch(): Promise<OrderBookSnapshot>;
}

// ── Feed error classification (#1639) ─────────────────────────────────────────

/**
 * Stable, non-leaking error codes surfaced by the ledger price feed.
 * Messages never include provider payloads, credentials, or raw error bodies.
 */
export type PriceFeedErrorCode = 'DENIED' | 'TIMEOUT' | 'MALFORMED' | 'FETCH_FAILED';

export class PriceFeedError extends Error {
    readonly code: PriceFeedErrorCode;
    readonly retryable: boolean;

    constructor(code: PriceFeedErrorCode, message: string, retryable: boolean) {
        super(message);
        this.name = 'PriceFeedError';
        this.code = code;
        this.retryable = retryable;
    }
}

const TIMEOUT_HINT = /timeout|timed out|etimedout|aborted/i;
const DENIED_HINT = /denied|forbidden|unauthori[sz]ed|401|403/i;

/**
 * Normalise an arbitrary thrown value into a {@link PriceFeedError} without
 * echoing the original message (which may contain provider payloads or
 * credentials). Classification is based on error name/code/status only.
 */
export function classifyPriceFeedError(error: unknown): PriceFeedError {
    if (error instanceof PriceFeedError) return error;

    const record = (error ?? {}) as {
        name?: unknown;
        code?: unknown;
        status?: unknown;
        message?: unknown;
    };
    const name = typeof record.name === 'string' ? record.name : '';
    const code = typeof record.code === 'string' ? record.code : '';
    const status = typeof record.status === 'number' ? record.status : undefined;
    const message = typeof record.message === 'string' ? record.message : '';

    if (status === 401 || status === 403 || DENIED_HINT.test(code) || DENIED_HINT.test(name)) {
        return new PriceFeedError('DENIED', 'Order book fetch denied by provider', false);
    }
    if (
        name === 'AbortError' ||
        name === 'TimeoutError' ||
        TIMEOUT_HINT.test(code) ||
        TIMEOUT_HINT.test(name) ||
        TIMEOUT_HINT.test(message)
    ) {
        return new PriceFeedError('TIMEOUT', 'Order book fetch timed out', true);
    }
    if (name === 'SyntaxError' || code === 'MALFORMED') {
        return new PriceFeedError('MALFORMED', 'Order book snapshot was malformed', false);
    }
    return new PriceFeedError('FETCH_FAILED', 'Order book fetch failed', true);
}

/** Validate that a fetched snapshot has the expected shape. */
function assertSnapshotShape(book: unknown): asserts book is OrderBookSnapshot {
    if (
        !book ||
        typeof book !== 'object' ||
        !Array.isArray((book as OrderBookSnapshot).bids) ||
        !Array.isArray((book as OrderBookSnapshot).asks)
    ) {
        throw new PriceFeedError('MALFORMED', 'Order book snapshot was malformed', false);
    }
}

/**
 * Subscribe to ledger-close events and call `onUpdate` with a freshly
 * computed `EnrichedDexPriceResult` on every new ledger.
 *
 * A single failing `fetcher.fetch()` never tears the subscription down — the
 * stream stays alive and keeps trying on the next ledger. That resilience,
 * however, previously made a *persistent* failure (expired credentials, a
 * renamed Horizon endpoint, a network partition) indistinguishable from a quiet
 * market: the subscription stops producing updates while remaining technically
 * active, with nothing logged. Pass `onError` to observe and alert on sustained
 * failures; it is invoked once per failed ledger event with the thrown error and
 * the triggering `LedgerEvent`, and its own exceptions are ignored so a broken
 * handler cannot break the feed.
 *
 * @param emitter  - Source of `'ledger'` events (e.g. Horizon SSE stream)
 * @param fetcher  - Fetches the current order book snapshot on demand
 * @param onUpdate - Called with the enriched price result after each ledger
 * @param onError  - Optional; called with `(error, ledger)` each time a per-ledger
 *                   fetch fails. Does not change the resilience behaviour — the
 *                   subscription stays alive regardless.
 * @returns Unsubscribe function – call it to stop receiving updates
 */
export function subscribeLedgerPriceFeed(
    emitter: LedgerEventEmitter,
    fetcher: OrderBookFetcher,
    onUpdate: PriceFeedUpdateHandler,
    onError?: (error: unknown, ledger: LedgerEvent) => void,
): () => void {
    const handler = async (ledger: LedgerEvent) => {
        try {
            const book = await fetcher.fetch();
            assertSnapshotShape(book);
            onUpdate(computeEnrichedDexPrice(book));
        } catch (error) {
            // Swallow individual fetch errors; the stream stays alive.
            // Surface a classified, non-leaking error so callers can alert on
            // sustained failures (denied / timeout / malformed / retryable).
            try {
                onError?.(classifyPriceFeedError(error), ledger);
            } catch {
                // A misbehaving error handler must not break the feed.
            }
        }
    };

    emitter.on('ledger', handler);
    return () => emitter.off('ledger', handler);
}
