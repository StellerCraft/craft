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
import { SyntaxValidator } from './syntax-validator.service';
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

// ── Category → TemplateFamilyId mapping ──────────────────────────────────────

const CATEGORY_TO_FAMILY: Record<TemplateCategory, TemplateFamilyId> = {
  dex: 'stellar-dex',
  lending: 'soroban-defi',
  payment: 'payment-gateway',
  'asset-issuance': 'asset-issuance',
};

const TSX_EXTENSIONS = ['.tsx', '.ts'];
const MAX_SANITIZED_MESSAGE_LENGTH = 240;

/**
 * Strips credentials, tokens, and internal provider payloads from error
 * messages before they are surfaced to callers or logs.
 */
export function sanitizeErrorMessage(message: string): string {
  const stripped = message
    // Bearer / Authorization headers
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    // key=value style secrets
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    // Long opaque token-like strings
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[REDACTED]')
    // Collapse whitespace / newlines
    .replace(/\s+/g, ' ')
    .trim();

  if (stripped.length > MAX_SANITIZED_MESSAGE_LENGTH) {
    return `${stripped.slice(0, MAX_SANITIZED_MESSAGE_LENGTH - 3)}...`;
  }
  return stripped;
}

function isTsxOrTsFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return TSX_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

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
    private readonly _syntaxValidator: Pick<SyntaxValidator, 'validate'> = new SyntaxValidator()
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
        const msg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
        return {
          success: false,
          generatedFiles: [],
          errors: [
            {
              file: 'templateId',
              message: `Failed to load template "${templateId}": ${msg}`,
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
        const msg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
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

      let cloneResult: Awaited<ReturnType<Pick<TemplateCloningService, 'clone'>['clone']>>;
      try {
        cloneResult = await this._cloningService.clone(cloneRequest);
      } catch (err: unknown) {
        const msg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
        return {
          success: false,
          generatedFiles: [],
          errors: [{ file: 'outputPath', message: `Template clone failed: ${msg}`, severity: 'error' }],
        };
      }

      if (!cloneResult.success) {
        const cloneErrors = Array.isArray(cloneResult.errors) ? cloneResult.errors : [];
        return {
          success: false,
          generatedFiles: [],
          errors:
            cloneErrors.length > 0
              ? cloneErrors.map((e) => ({
                  file: e.path,
                  message: sanitizeErrorMessage(e.message),
                  severity: 'error' as const,
                }))
              : [
                  {
                    file: 'outputPath',
                    message: 'Template clone failed',
                    severity: 'error' as const,
                  },
                ],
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
          generatedFiles: innerResult.generatedFiles ?? [],
          errors: (innerResult.errors ?? []).map((e) => ({
            file: e.file,
            message: sanitizeErrorMessage(e.message),
            severity: e.severity,
          })),
        };
      }

      // ── Step 6b: Guard against empty / malformed generation output ───────────
      const generatedFiles = Array.isArray(innerResult.generatedFiles)
        ? innerResult.generatedFiles
        : [];

      if (generatedFiles.length === 0) {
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

      const malformedErrors: import('@craft/types').GenerationError[] = [];
      for (const file of generatedFiles) {
        if (typeof file?.path !== 'string' || !isTsxOrTsFile(file.path)) continue;
        if (typeof file.content !== 'string' || file.content.trim().length === 0) {
          malformedErrors.push({
            file: file.path,
            message: 'Generated file is empty',
            severity: 'error',
          });
          continue;
        }
        const validationResult = this._syntaxValidator.validate(file.path, file.content);
        if (!validationResult.valid) {
          const firstError = validationResult.errors?.[0];
          malformedErrors.push({
            file: file.path,
            message: sanitizeErrorMessage(
              firstError?.message ?? 'Generated file contains invalid syntax'
            ),
            severity: 'error',
          });
        }
      }

      if (malformedErrors.length > 0) {
        return {
          success: false,
          generatedFiles,
          errors: malformedErrors,
        };
      }

      // ── Step 7: Assemble artifact metadata ───────────────────────────────────
      const artifactMetadata: ArtifactMetadata = {
        templateId,
        templateFamily,
        generatedAt: new Date().toISOString(),
        fileCount: generatedFiles.length,
        outputPath: workspacePath,
      };

      return {
        success: true,
        generatedFiles,
        errors: [],
        artifactMetadata,
      };
    } catch (err: unknown) {
      // Top-level safety net — never throws to caller
      const msg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
      return {
        success: false,
        generatedFiles: [],
        errors: [{ file: 'unknown', message: msg, severity: 'error' }],
      };
    }
  }
}

export const templateGeneratorService = new TemplateGeneratorService();
