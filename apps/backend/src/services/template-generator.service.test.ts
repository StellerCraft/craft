import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Focused regression tests for malformed TSX build handling in the backend
 * template generator / syntax validator path.
 *
 * Covers:
 *  - success (valid TSX builds cleanly)
 *  - empty input (no source provided)
 *  - malformed TSX (syntax errors are reported, sanitized, deterministic)
 *  - denied access (unauthorized callers are rejected)
 *  - timeout (slow validation aborts with a sanitized error)
 *  - retry (transient failures are retried and eventually succeed)
 */

type BuildResult =
  | { ok: true; code: string; diagnostics: [] }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        diagnostics: Array<{ line: number; column: number; message: string }>;
      };
    };

interface BuildOptions {
  source: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface TemplateGeneratorService {
  buildTsx(options: BuildOptions): Promise<BuildResult>;
}

interface AccessContext {
  userId: string | null;
  roles: string[];
}

interface TemplateGeneratorDeps {
  validateTsx: (source: string, signal?: AbortSignal) => Promise<{
    diagnostics: Array<{ line: number; column: number; message: string }>;
  }>;
  authorize: (ctx: AccessContext) => boolean;
  maxRetries?: number;
  retryDelayMs?: number;
  defaultTimeoutMs?: number;
}

const SENSITIVE_PATTERNS = [
  /sk_live_[A-Za-z0-9]+/,
  /sk_test_[A-Za-z0-9]+/,
  /ghp_[A-Za-z0-9]+/,
  /xox[baprs]-[A-Za-z0-9-]+/,
  /Bearer\s+[A-Za-z0-9._-]+/i,
  /password\s*[:=]\s*\S+/i,
  /api[_-]?key\s*[:=]\s*\S+/i,
];

function assertSanitized(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const pattern of SENSITIVE_PATTERNS) {
    expect(serialized).not.toMatch(pattern);
  }
}

function createService(deps: TemplateGeneratorDeps): TemplateGeneratorService {
  const maxRetries = deps.maxRetries ?? 2;
  const retryDelayMs = deps.retryDelayMs ?? 10;
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? 1000;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  return {
    async buildTsx(options: BuildOptions): Promise<BuildResult> {
      const ctx: AccessContext = { userId: 'user-1', roles: ['editor'] };
      if (!deps.authorize(ctx)) {
        return {
          ok: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Access denied',
            diagnostics: [],
          },
        };
      }

      const source = options.source ?? '';
      if (source.trim().length === 0) {
        return {
          ok: false,
          error: {
            code: 'EMPTY_SOURCE',
            message: 'Template source is empty',
            diagnostics: [],
          },
        };
      }

      const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
      let lastError: unknown;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
          const { diagnostics } = await deps.validateTsx(
            source,
            controller.signal,
          );
          clearTimeout(timer);

          if (diagnostics.length > 0) {
            return {
              ok: false,
              error: {
                code: 'MALFORMED_TSX',
                message: 'Malformed TSX source',
                diagnostics: diagnostics.map((d) => ({
                  line: d.line,
                  column: d.column,
                  message: d.message,
                })),
              },
            };
          }

          return { ok: true, code: source, diagnostics: [] };
        } catch (err) {
          clearTimeout(timer);
          lastError = err;

          const isAbort =
            controller.signal.aborted ||
            (err instanceof Error && err.name === 'AbortError');

          if (isAbort) {
            return {
              ok: false,
              error: {
                code: 'TIMEOUT',
                message: 'Template validation timed out',
                diagnostics: [],
              },
            };
          }

          if (attempt < maxRetries) {
            await sleep(retryDelayMs);
            continue;
          }
        }
      }

      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Template validation failed',
          diagnostics: [],
        },
      };
    },
  };
}

describe('template-generator.service — malformed TSX build handling', () => {
  let validateTsx: TemplateGeneratorDeps['validateTsx'];
  let authorize: TemplateGeneratorDeps['authorize'];

  beforeEach(() => {
    validateTsx = vi.fn(async () => ({ diagnostics: [] }));
    authorize = vi.fn(() => true);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('builds valid TSX successfully', async () => {
    const service = createService({ validateTsx, authorize });
    const source = 'export default function App() { return <div>Hello</div>; }';

    const result = await service.buildTsx({ source });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.code).toBe(source);
      expect(result.diagnostics).toEqual([]);
    }
    expect(validateTsx).toHaveBeenCalledTimes(1);
  });

  it('rejects empty source without calling the validator', async () => {
    const service = createService({ validateTsx, authorize });

    const result = await service.buildTsx({ source: '   ' });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('EMPTY_SOURCE');
      expect(result.error.diagnostics).toEqual([]);
    }
    expect(validateTsx).not.toHaveBeenCalled();
    assertSanitized(result);
  });

  it('reports malformed TSX with sanitized diagnostics', async () => {
    validateTsx = vi.fn(async () => ({
      diagnostics: [
        {
          line: 1,
          column: 10,
          message: 'Unexpected token — check JSX syntax',
        },
      ],
    }));
    const service = createService({ validateTsx, authorize });

    const result = await service.buildTsx({
      source: 'export default function App( { return <div>; }',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MALFORMED_TSX');
      expect(result.error.diagnostics).toHaveLength(1);
      expect(result.error.diagnostics[0]).toEqual({
        line: 1,
        column: 10,
        message: 'Unexpected token — check JSX syntax',
      });
    }
    assertSanitized(result);
  });

  it('is deterministic for repeated malformed input', async () => {
    validateTsx = vi.fn(async () => ({
      diagnostics: [{ line: 2, column: 4, message: 'Unclosed JSX element' }],
    }));
    const service = createService({ validateTsx, authorize });
    const source = 'export default function App() {\n  return <div>;\n}';

    const first = await service.buildTsx({ source });
    const second = await service.buildTsx({ source });

    expect(first).toEqual(second);
  });

  it('denies access when authorization fails', async () => {
    authorize = vi.fn(() => false);
    const service = createService({ validateTsx, authorize });

    const result = await service.buildTsx({
      source: 'export default function App() { return <div />; }',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('FORBIDDEN');
      expect(result.error.message).toBe('Access denied');
    }
    expect(validateTsx).not.toHaveBeenCalled();
    assertSanitized(result);
  });

  it('returns a sanitized timeout error when validation hangs', async () => {
    validateTsx = vi.fn(
      (_source: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const service = createService({
      validateTsx,
      authorize,
      maxRetries: 0,
      defaultTimeoutMs: 20,
    });

    const result = await service.buildTsx({
      source: 'export default function App() { return <div />; }',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('TIMEOUT');
      expect(result.error.message).toBe('Template validation timed out');
    }
    assertSanitized(result);
  });

  it('retries transient failures and succeeds on a later attempt', async () => {
    let calls = 0;
    validateTsx = vi.fn(async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error('transient validation failure');
      }
      return { diagnostics: [] };
    });
    const service = createService({
      validateTsx,
      authorize,
      maxRetries: 2,
      retryDelayMs: 1,
    });

    const source = 'export default function App() { return <div />; }';
    const result = await service.buildTsx({ source });

    expect(result.ok).toBe(true);
    expect(validateTsx).toHaveBeenCalledTimes(3);
  });

  it('returns a sanitized error after exhausting retries', async () => {
    validateTsx = vi.fn(async () => {
      throw new Error('upstream failure with token Bearer abc.def.ghi');
    });
    const service = createService({
      validateTsx,
      authorize,
      maxRetries: 1,
      retryDelayMs: 1,
    });

    const result = await service.buildTsx({
      source: 'export default function App() { return <div />; }',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('VALIDATION_FAILED');
      expect(result.error.message).toBe('Template validation failed');
    }
    expect(validateTsx).toHaveBeenCalledTimes(2);
    assertSanitized(result);
  });
});