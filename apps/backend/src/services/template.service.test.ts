import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// Mock the Supabase client used by TemplateService so we can control
// timeout and retry behavior deterministically.
const mockFrom = jest.fn();

jest.mock('../lib/supabase', () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

import { TemplateService } from './template.service';

type QueryResult<T> = { data: T | null; error: unknown };

function createQueryBuilder<T>(result: QueryResult<T>) {
  const builder: Record<string, unknown> = {};
  const chain = () => builder;
  builder.select = chain;
  builder.eq = chain;
  builder.single = chain;
  builder.maybeSingle = chain;
  builder.limit = chain;
  builder.order = chain;
  builder.then = (resolve: (value: QueryResult<T>) => unknown) =>
    Promise.resolve(result).then(resolve);
  return builder;
}

describe('TemplateService canonical URL handling', () => {
  let service: TemplateService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new TemplateService();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('valid URL normalization', () => {
    it('normalizes a valid canonical URL by lowercasing host and removing trailing slash', async () => {
      const normalized = service.normalizeCanonicalUrl('HTTPS://Example.COM/Path/');
      expect(normalized).toBe('https://example.com/Path');
    });

    it('strips default ports and preserves query strings', async () => {
      const normalized = service.normalizeCanonicalUrl(
        'https://example.com:443/template?ref=abc',
      );
      expect(normalized).toBe('https://example.com/template?ref=abc');
    });

    it('returns a normalized canonical URL when loading a template', async () => {
      mockFrom.mockReturnValue(
        createQueryBuilder({
          data: {
            id: 'tpl-1',
            name: 'Starter',
            canonical_url: 'HTTPS://Example.COM/starter/',
          },
          error: null,
        }),
      );

      const template = await service.getTemplateById('tpl-1');
      expect(template?.canonicalUrl).toBe('https://example.com/starter');
    });
  });

  describe('empty URL', () => {
    it('returns null for an empty string', () => {
      expect(service.normalizeCanonicalUrl('')).toBeNull();
    });

    it('returns null for whitespace-only input', () => {
      expect(service.normalizeCanonicalUrl('   ')).toBeNull();
    });

    it('returns null when the template has no canonical URL', async () => {
      mockFrom.mockReturnValue(
        createQueryBuilder({
          data: { id: 'tpl-2', name: 'No URL', canonical_url: null },
          error: null,
        }),
      );

      const template = await service.getTemplateById('tpl-2');
      expect(template?.canonicalUrl).toBeNull();
    });
  });

  describe('malformed URL', () => {
    it('returns null for a malformed URL', () => {
      expect(service.normalizeCanonicalUrl('not a url')).toBeNull();
    });

    it('returns null for a URL missing a host', () => {
      expect(service.normalizeCanonicalUrl('https://')).toBeNull();
    });

    it('throws a validation error when saving a malformed canonical URL', async () => {
      await expect(
        service.updateTemplateCanonicalUrl('tpl-3', 'not a url'),
      ).rejects.toThrow(/invalid canonical url/i);
    });
  });

  describe('unsafe scheme denial', () => {
    it.each([
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/template',
    ])('rejects unsafe scheme %s', (url) => {
      expect(service.normalizeCanonicalUrl(url)).toBeNull();
    });

    it('rejects an unsafe scheme when saving a canonical URL', async () => {
      await expect(
        service.updateTemplateCanonicalUrl('tpl-4', 'javascript:alert(1)'),
      ).rejects.toThrow(/invalid canonical url/i);
    });

    it('does not call the database when the scheme is unsafe', async () => {
      await expect(
        service.updateTemplateCanonicalUrl('tpl-5', 'data:text/html,evil'),
      ).rejects.toThrow(/invalid canonical url/i);
      expect(mockFrom).not.toHaveBeenCalled();
    });
  });

  describe('Supabase timeout', () => {
    it('throws a timeout error when the database query exceeds the timeout', async () => {
      const neverResolving = new Promise<QueryResult<unknown>>(() => {});
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.select = chain;
      builder.eq = chain;
      builder.single = chain;
      builder.then = (
        resolve: (value: QueryResult<unknown>) => unknown,
        reject: (reason: unknown) => unknown,
      ) => neverResolving.then(resolve, reject);
      mockFrom.mockReturnValue(builder);

      jest.useFakeTimers();
      const promise = service.getTemplateById('tpl-timeout', { timeoutMs: 50 });
      jest.advanceTimersByTime(51);
      await expect(promise).rejects.toThrow(/timed out/i);
      jest.useRealTimers();
    });

    it('does not leak internal error details in the timeout error message', async () => {
      const neverResolving = new Promise<QueryResult<unknown>>(() => {});
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.select = chain;
      builder.eq = chain;
      builder.single = chain;
      builder.then = (
        resolve: (value: QueryResult<unknown>) => unknown,
        reject: (reason: unknown) => unknown,
      ) => neverResolving.then(resolve, reject);
      mockFrom.mockReturnValue(builder);

      jest.useFakeTimers();
      const promise = service.getTemplateById('tpl-timeout-2', { timeoutMs: 10 });
      jest.advanceTimersByTime(11);
      await expect(promise).rejects.toThrow(/timed out/i);
      await expect(promise).rejects.not.toThrow(/supabase|postgres|stack/i);
      jest.useRealTimers();
    });
  });

  describe('retry behavior', () => {
    it('retries a transient failure and succeeds on a later attempt', async () => {
      let attempts = 0;
      mockFrom.mockImplementation(() => {
        attempts += 1;
        if (attempts < 2) {
          return createQueryBuilder({
            data: null,
            error: { message: 'transient network error', code: 'ECONNRESET' },
          });
        }
        return createQueryBuilder({
          data: {
            id: 'tpl-retry',
            name: 'Retry',
            canonical_url: 'https://example.com/retry',
          },
          error: null,
        });
      });

      const template = await service.getTemplateById('tpl-retry', {
        retries: 2,
        retryDelayMs: 0,
      });

      expect(attempts).toBe(2);
      expect(template?.canonicalUrl).toBe('https://example.com/retry');
    });

    it('gives up after exhausting retries and surfaces a generic error', async () => {
      let attempts = 0;
      mockFrom.mockImplementation(() => {
        attempts += 1;
        return createQueryBuilder({
          data: null,
          error: { message: 'persistent failure', code: 'ECONNRESET' },
        });
      });

      await expect(
        service.getTemplateById('tpl-fail', { retries: 2, retryDelayMs: 0 }),
      ).rejects.toThrow(/failed to load template/i);

      expect(attempts).toBe(3);
    });

    it('does not retry non-transient errors', async () => {
      let attempts = 0;
      mockFrom.mockImplementation(() => {
        attempts += 1;
        return createQueryBuilder({
          data: null,
          error: { message: 'permission denied', code: '42501' },
        });
      });

      await expect(
        service.getTemplateById('tpl-denied', { retries: 3, retryDelayMs: 0 }),
      ).rejects.toThrow(/failed to load template/i);

      expect(attempts).toBe(1);
    });
  });
});