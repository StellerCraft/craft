import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  generateMockStellarData,
  MockStellarGeneratorError,
  type MockStellarGeneratorOptions,
  type MockStellarData,
} from './mock-stellar-generator';

const BASE_OPTIONS: MockStellarGeneratorOptions = {
  seed: 'test-seed-001',
  network: 'testnet',
};

describe('mock-stellar-generator Soroban timestamp handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('success', () => {
    it('produces deterministic timestamps for a given seed', () => {
      const first = generateMockStellarData(BASE_OPTIONS);
      const second = generateMockStellarData(BASE_OPTIONS);

      expect(first.soroban.timestamp).toBe(second.soroban.timestamp);
      expect(first.soroban.timestamp).toBeTypeOf('number');
      expect(Number.isFinite(first.soroban.timestamp)).toBe(true);
    });

    it('produces identical full output across repeated calls with the same seed', () => {
      const first = generateMockStellarData(BASE_OPTIONS);
      const second = generateMockStellarData(BASE_OPTIONS);

      expect(second).toEqual(first);
    });

    it('produces different timestamps for different seeds', () => {
      const a = generateMockStellarData({ ...BASE_OPTIONS, seed: 'seed-a' });
      const b = generateMockStellarData({ ...BASE_OPTIONS, seed: 'seed-b' });

      expect(a.soroban.timestamp).not.toBe(b.soroban.timestamp);
    });

    it('returns a timestamp within a sane Unix-seconds range', () => {
      const result = generateMockStellarData(BASE_OPTIONS);

      // Soroban timestamps are Unix seconds; sanity-check against a broad window.
      expect(result.soroban.timestamp).toBeGreaterThanOrEqual(0);
      expect(result.soroban.timestamp).toBeLessThanOrEqual(4_102_444_800);
    });

    it('accepts an explicit valid timestamp override', () => {
      const explicit = 1_700_000_000;
      const result = generateMockStellarData({
        ...BASE_OPTIONS,
        timestamp: explicit,
      });

      expect(result.soroban.timestamp).toBe(explicit);
    });

    it('is deterministic when an explicit timestamp override is provided', () => {
      const explicit = 1_700_000_000;
      const first = generateMockStellarData({ ...BASE_OPTIONS, timestamp: explicit });
      const second = generateMockStellarData({ ...BASE_OPTIONS, timestamp: explicit });

      expect(first.soroban.timestamp).toBe(explicit);
      expect(second).toEqual(first);
    });
  });

  describe('empty / missing timestamp input', () => {
    it('falls back to a deterministic timestamp when timestamp is omitted', () => {
      const { timestamp: _omit, ...withoutTimestamp } = {
        ...BASE_OPTIONS,
        timestamp: undefined,
      } as MockStellarGeneratorOptions & { timestamp?: number };

      const result = generateMockStellarData(withoutTimestamp as MockStellarGeneratorOptions);
      const again = generateMockStellarData(withoutTimestamp as MockStellarGeneratorOptions);

      expect(result.soroban.timestamp).toBeTypeOf('number');
      expect(Number.isFinite(result.soroban.timestamp)).toBe(true);
      expect(result.soroban.timestamp).toBe(again.soroban.timestamp);
    });

    it('treats null timestamp as missing and falls back deterministically', () => {
      const withNull = {
        ...BASE_OPTIONS,
        timestamp: null,
      } as unknown as MockStellarGeneratorOptions;

      const result = generateMockStellarData(withNull);
      const again = generateMockStellarData(withNull);

      expect(result.soroban.timestamp).toBeTypeOf('number');
      expect(Number.isFinite(result.soroban.timestamp)).toBe(true);
      expect(result.soroban.timestamp).toBe(again.soroban.timestamp);
    });

    it('treats an empty string timestamp as missing and falls back deterministically', () => {
      const withEmpty = {
        ...BASE_OPTIONS,
        timestamp: '',
      } as unknown as MockStellarGeneratorOptions;

      const result = generateMockStellarData(withEmpty);
      const again = generateMockStellarData(withEmpty);

      expect(result.soroban.timestamp).toBeTypeOf('number');
      expect(Number.isFinite(result.soroban.timestamp)).toBe(true);
      expect(result.soroban.timestamp).toBe(again.soroban.timestamp);
    });

    it('does not depend on wall-clock time when timestamp is missing', () => {
      const first = generateMockStellarData(BASE_OPTIONS);

      vi.setSystemTime(new Date('2030-06-15T12:34:56.000Z'));

      const second = generateMockStellarData(BASE_OPTIONS);

      expect(second.soroban.timestamp).toBe(first.soroban.timestamp);
    });
  });

  describe('malformed timestamp input', () => {
    it.each([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['negative number', -1],
      ['non-numeric string', 'not-a-timestamp'],
      ['object', { value: 123 }],
      ['array', [123]],
      ['boolean', true],
    ])('rejects malformed timestamp (%s) with a consistent error', (_label, badValue) => {
      const options = {
        ...BASE_OPTIONS,
        timestamp: badValue,
      } as unknown as MockStellarGeneratorOptions;

      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);

      try {
        generateMockStellarData(options);
      } catch (error) {
        expect(error).toBeInstanceOf(MockStellarGeneratorError);
        const err = error as MockStellarGeneratorError;
        expect(err.code).toBe('INVALID_TIMESTAMP');
        expect(err.message).toMatch(/timestamp/i);
        // Error must not leak raw internal payloads.
        expect(err.message).not.toContain('stack');
      }
    });

    it('rejects a timestamp that is not a safe integer', () => {
      const options = {
        ...BASE_OPTIONS,
        timestamp: 1.5,
      } as unknown as MockStellarGeneratorOptions;

      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);
    });

    it('rejects a timestamp beyond the safe integer range', () => {
      const options = {
        ...BASE_OPTIONS,
        timestamp: Number.MAX_SAFE_INTEGER + 1,
      } as unknown as MockStellarGeneratorOptions;

      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);
    });
  });

  describe('denied / invalid input handling', () => {
    it('rejects a missing seed with a consistent error', () => {
      const options = {
        network: 'testnet',
      } as unknown as MockStellarGeneratorOptions;

      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);

      try {
        generateMockStellarData(options);
      } catch (error) {
        const err = error as MockStellarGeneratorError;
        expect(err.code).toBe('INVALID_SEED');
      }
    });

    it('rejects an empty seed', () => {
      const options = { ...BASE_OPTIONS, seed: '' };

      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);
    });

    it('rejects an unsupported network', () => {
      const options = {
        ...BASE_OPTIONS,
        network: 'mainnet' as unknown as MockStellarGeneratorOptions['network'],
      };

      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);
    });

    it('does not leak sensitive option values in error messages', () => {
      const secretLike = ['sk', 'live', 'x'.repeat(24)].join('_');
      const options = {
        ...BASE_OPTIONS,
        seed: secretLike,
        timestamp: 'bad',
      } as unknown as MockStellarGeneratorOptions;

      try {
        generateMockStellarData(options);
        expect.fail('expected generateMockStellarData to throw');
      } catch (error) {
        const err = error as MockStellarGeneratorError;
        expect(err.message).not.toContain(secretLike);
      }
    });
  });

  describe('timeout behavior', () => {
    it('completes synchronously without hanging when timers are advanced', () => {
      const result = generateMockStellarData(BASE_OPTIONS);

      vi.advanceTimersByTime(60_000);

      expect(result.soroban.timestamp).toBeTypeOf('number');
      expect(Number.isFinite(result.soroban.timestamp)).toBe(true);
    });

    it('respects an explicit timeout option and fails fast when exceeded', () => {
      const options = {
        ...BASE_OPTIONS,
        timeoutMs: 0,
      } as MockStellarGeneratorOptions & { timeoutMs?: number };

      // A zero/negative timeout must be rejected rather than silently hanging.
      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);
    });

    it('rejects a negative timeout option', () => {
      const options = {
        ...BASE_OPTIONS,
        timeoutMs: -100,
      } as MockStellarGeneratorOptions & { timeoutMs?: number };

      expect(() => generateMockStellarData(options)).toThrow(MockStellarGeneratorError);
    });
  });

  describe('retry / idempotency', () => {
    it('returns identical output on repeated generation (idempotent)', () => {
      const results: MockStellarData[] = [];
      for (let i = 0; i < 5; i += 1) {
        results.push(generateMockStellarData(BASE_OPTIONS));
      }

      for (const result of results) {
        expect(result).toEqual(results[0]);
      }
    });

    it('recovers deterministically after a failed attempt (retry)', () => {
      const badOptions = {
        ...BASE_OPTIONS,
        timestamp: 'invalid',
      } as unknown as MockStellarGeneratorOptions;

      expect(() => generateMockStellarData(badOptions)).toThrow(MockStellarGeneratorError);

      const recovered = generateMockStellarData(BASE_OPTIONS);
      const expected = generateMockStellarData(BASE_OPTIONS);

      expect(recovered).toEqual(expected);
    });

    it('does not mutate the input options object', () => {
      const options: MockStellarGeneratorOptions = { ...BASE_OPTIONS };
      const snapshot = JSON.stringify(options);

      generateMockStellarData(options);

      expect(JSON.stringify(options)).toBe(snapshot);
    });

    it('produces consistent error responses across repeated invalid calls', () => {
      const badOptions = {
        ...BASE_OPTIONS,
        timestamp: Number.NaN,
      } as unknown as MockStellarGeneratorOptions;

      const capture = () => {
        try {
          generateMockStellarData(badOptions);
          return null;
        } catch (error) {
          const err = error as MockStellarGeneratorError;
          return { code: err.code, message: err.message };
        }
      };

      const first = capture();
      const second = capture();

      expect(first).not.toBeNull();
      expect(second).toEqual(first);
    });
  });
});