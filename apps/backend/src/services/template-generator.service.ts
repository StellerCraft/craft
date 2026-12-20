/**
 * TemplateGeneratorService
 *
 * Top-level orchestration layer for template code generation.
 * Accepts a GenerationRequest, validates it, resolves the template family
 * from Supabase via TemplateService, delegates file generation to
 * CodeGeneratorService, and returns a GenerationResultWithMetadata that
 * downstream deployment services can consume without re-querying the database.
 *
 * Feature: template-generator-entrypoint
 * Issue branch: issue-061-implement-template-generator-entrypoint
 * Updated: issue-062-implement-template-cloning-logic
 */

import { validateCustomizationConfig } from '@/lib/customization/validate';
import { templateService, TemplateService } from './template.service';
import {
  CodeGeneratorService,
  TemplateFamilyId,
  codeGeneratorService,
} from './code-generator.service';
import {
  TemplateCloningService,
  templateCloningService,
  type CloneRequest,
} from './template-cloning.service';
import { SyntaxValidator, syntaxValidator } from './syntax-validator';
import type { TemplateCategory } from '@craft/types';

// ── Re-exports from @craft/types ──────────────────────────────────────────────

export type {
  GenerationRequest,
  GenerationResult,
  GenerationError,
  GeneratedFile,
} from '@craft/types';

// ── ArtifactMetadata ──────────────────────────────────────────────────────────

export interface ArtifactMetadata {
  /** Echoed from the original GenerationRequest. */
  templateId: string;
  /** Resolved from the template's category field. */
  templateFamily: TemplateFamilyId;
  /** ISO 8601 timestamp of when generation completed. */
  generatedAt: string;
  /** Number of files in generatedFiles — always equals generatedFiles.length. */
  fileCount: number;
  /** Echoed from the original GenerationRequest. */
  outputPath: string;
}

// ── GenerationResultWithMetadata ──────────────────────────────────────────────

export type GenerationResultWithMetadata = import('@craft/types').GenerationResult & {
  /** Present only when success is true. */
  artifactMetadata?: ArtifactMetadata;
};

// ── Error sanitization ────────────────────────────────────────────────────────

/**
 * Maximum length for any error message surfaced to callers. Keeps internal
 * provider payloads, stack traces, and oversized diagnostics out of responses.
 */
const MAX_ERROR_MESSAGE_LENGTH = 300;

/**
 * Patterns that commonly indicate credentials or internal provider payloads.
 * Matches are redacted before an error message leaves this service.
 */
const SENSITIVE_PATTERNS: RegExp[] = [
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/gi,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\b(?:api[_-]?key|secret|token|password|authorization)\s*[:=]\s*["']?[^\s"',;]{4,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/**
 * Sanitizes an arbitrary error message so it is safe to return to callers.
 * Redacts credential-shaped substrings, collapses whitespace, and truncates.
 */
export function sanitizeErrorMessage(message: string): string {
  let sanitized = typeof message === 'string' ? message : String(message ?? '');
  for (const pattern of SENSITIVE_PATTERNS) {
    sanitized = sanitized.replace(pattern, '[redacted]');
  }
  sanitized = sanitized.replace(/\s+/g, ' ').trim();
  if (sanitized.length > MAX_ERROR_MESSAGE_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
  }
  return sanitized || 'Unexpected error';
}

/** Extracts a sanitized message from an unknown thrown value. */
function toSafeMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return sanitizeErrorMessage(raw);
}

/** Detects timeout-shaped errors from downstream services. */
function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return /\btimed?\s?out\b|\btimeout\b/i.test(err.message);
}

// ── Category → TemplateFamilyId mapping ──────────────────────────────────────

const CATEGORY_TO_FAMILY: Record<TemplateCategory, TemplateFamilyId> = {
  dex: 'stellar-dex',
  lending: 'soroban-defi',
  payment: 'payment-gateway',
  'asset-issuance': 'asset-issuance',
};

/**
 * Maps a TemplateCategory to its corresponding TemplateFamilyId.
 * Pure function — deterministic and exhaustive over all four categories.
 */
export function mapCategoryToFamily(category: TemplateCategory): TemplateFamilyId {
  const family = CATEGORY_TO_FAMILY[category];
  if (!family) {
    throw new Error(`Unknown template category: ${category}`);
  }
  return family;
}

// ── TemplateGeneratorService ──────────────────────────────────────────────────

export class TemplateGeneratorService {
  constructor(
    private readonly _templateService: Pick<TemplateService, 'getTemplate'> = templateService,
    private readonly _codeGeneratorService: Pick<CodeGeneratorService, 'generate'> = codeGeneratorService,
    private readonly _cloningService: Pick<TemplateCloningService, 'clone'> = templateCloningService,
    private readonly _syntaxValidator: Pick<SyntaxValidator, 'validate'> = syntaxValidator
  ) {}

  /**
   * Orchestrate a full generation run.
   *
   * Steps:
   *   1. Validate templateId and customization payload
   *   2. Load template from TemplateService
   *   3. Map template category to TemplateFamilyId
   *   4. Delegate to CodeGeneratorService
   *   5. Assemble and return ArtifactMetadata on success
   *
   * Never throws — all error paths return a resolved Promise<GenerationResultWithMetadata>.
   */
  async generate(request: unknown): Promise<GenerationResultWithMetadata> {
    try {
      // ── Step 1: Validate request shape ──────────────────────────────────────
      const req = request as { templateId?: unknown; customization?: unknown; outputPath?: unknown };

      const templateId = typeof req?.templateId === 'string' ? req.templateId.trim() : '';
      if (!templateId) {
        return {
          success: false,
          generatedFiles: [],
          errors: [{ file: 'templateId', message: 'templateId is required', severity: 'error' }],
        };
      }

      const outputPath = typeof req?.outputPath === 'string' ? req.outputPath : '';

      // ── Step 2: Validate customization payload ───────────────────────────────
      const validation = validateCustomizationConfig(req?.customization);
      if (!validation.valid) {
        return {
          success: false,
          generatedFiles: [],
          errors: validation.errors.map((e) => ({
            file: e.field,
            message: e.message,
            severity: 'error' as const,
          })),
        };
      }

      const customization = req.customization as import('@craft/types').CustomizationConfig;

      // ── Step 3: Load template ────────────────────────────────────────────────
      let template: import('@craft/types').Template;
      try {
        template = await this._templateService.getTemplate(templateId);
      } catch (err: unknown) {
        const msg = toSafeMessage(err);
        const timedOut = isTimeoutError(err);
        return {
          success: false,
          generatedFiles: [],
          errors: [
            {
              file: 'templateId',
              message: timedOut
                ? `Timed out while loading template "${templateId}"`
                : `Failed to load template "${templateId}": ${msg}`,
              severity: 'error',
            },
          ],
        };
      }

      if (!template) {
        return {
          success: false,
          generatedFiles: [],
          errors: [
            {
              file: 'templateId',
              message: `Template not found: ${templateId}`,
              severity: 'error',
            },
          ],
        };
      }

      // ── Step 4: Resolve template family ─────────────────────────────────────
      let templateFamily: TemplateFamilyId;
      try {
        templateFamily = mapCategoryToFamily(template.category);
      } catch (err: unknown) {
        const msg = toSafeMessage(err);
        return {
          success: false,
          generatedFiles: [],
          errors: [
            {
              file: 'templateId',
              message: `Cannot resolve template family for "${templateId}": ${msg}`,
              severity: 'error',
            },
          ],
        };
      }

      // ── Step 5: Clone template into workspace ────────────────────────────────
      const runId = crypto.randomUUID();
      const cloneRequest: CloneRequest = {
        source: { type: 'local', path: template.baseRepositoryUrl },
        workspaceRoot: outputPath || '/tmp/craft-workspaces',
        runId,
      };

      let cloneResult: Awaited<ReturnType<TemplateCloningService['clone']>>;
      try {
        cloneResult = await this._cloningService.clone(cloneRequest);
      } catch (err: unknown) {
        const msg = toSafeMessage(err);
        const timedOut = isTimeoutError(err);
        return {
          success: false,
          generatedFiles: [],
          errors: [
            {
              file: 'workspace',
              message: timedOut
                ? 'Timed out while cloning template workspace'
                : `Failed to clone template workspace: ${msg}`,
              severity: 'error',
            },
          ],
        };
      }

      if (!cloneResult.success) {
        return {
          success: false,
          generatedFiles: [],
          errors: cloneResult.errors.map((e) => ({
            file: e.path,
            message: sanitizeErrorMessage(e.message),
            severity: 'error' as const,
          })),
        };
      }

      const workspacePath = cloneResult.workspacePath ?? outputPath;

      // ── Step 6: Generate code ────────────────────────────────────────────────
      const innerResult = this._codeGeneratorService.generate({
        templateId,
        customization,
        outputPath: workspacePath,
        templateFamily,
      });

      if (!innerResult.success) {
        return {
          success: false,
          generatedFiles: innerResult.generatedFiles,
          errors: innerResult.errors,
        };
      }

      // ── Step 7: Validate syntax of generated TS/TSX/JSON files ───────────────
      // Deterministic ordering: files are validated in the order produced by the
      // generator, and errors within a file are sorted by line then message so
      // repeated runs yield identical error payloads.
      const syntaxErrors: import('@craft/types').GenerationError[] = [];
      for (const file of innerResult.generatedFiles) {
        let result: ReturnType<SyntaxValidator['validate']>;
        try {
          result = this._syntaxValidator.validate(file);
        } catch (err: unknown) {
          syntaxErrors.push({
            file: file.path,
            message: `Syntax validation failed: ${toSafeMessage(err)}`,
            severity: 'error',
          });
          continue;
        }
        if (!result.valid) {
          const fileErrors = [...result.errors]
            .map((err) => ({
              file: err.file || file.path,
              message: sanitizeErrorMessage(err.message),
              line: err.line,
              severity: 'error' as const,
            }))
            .sort((a, b) => {
              const lineA = a.line ?? Number.MAX_SAFE_INTEGER;
              const lineB = b.line ?? Number.MAX_SAFE_INTEGER;
              if (lineA !== lineB) return lineA - lineB;
              return a.message.localeCompare(b.message);
            });
          syntaxErrors.push(...fileErrors);
        }
      }

      if (syntaxErrors.length > 0) {
        return {
          success: false,
          generatedFiles: innerResult.generatedFiles,
          errors: syntaxErrors,
        };
      }

      // ── Step 7b: Guard against empty generated output ────────────────────────
      if (innerResult.generatedFiles.length === 0) {
        return {
          success: false,
          generatedFiles: [],
          errors: [
            {
              file: 'generatedFiles',
              message: 'Code generation produced no files',
              severity: 'error',
            },
          ],
        };
      }

      // ── Step 8: Assemble artifact metadata ───────────────────────────────────
      const artifactMetadata: ArtifactMetadata = {
        templateId,
        templateFamily,
        generatedAt: new Date().toISOString(),
        fileCount: innerResult.generatedFiles.length,
        outputPath: workspacePath,
      };

      return {
        success: true,
        generatedFiles: innerResult.generatedFiles,
        errors: [],
        artifactMetadata,
      };
    } catch (err: unknown) {
      // Top-level safety net — never throws to caller. No partial state is
      // retained between invocations, so callers may safely retry.
      const msg = toSafeMessage(err);
      return {
        success: false,
        generatedFiles: [],
        errors: [{ file: 'unknown', message: msg, severity: 'error' }],
      };
    }
  }
}

export const templateGeneratorService = new TemplateGeneratorService();
