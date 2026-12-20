/**
 * SyntaxValidator
 *
 * Validates the syntactic correctness of generated TypeScript and JSON files
 * without executing them. Uses the TypeScript compiler API for .ts files and
 * JSON.parse for .json files. All other file types are considered valid by default.
 *
 * Feature: generated-code-syntax-validation-property-test
 */

import * as ts from 'typescript';
import type { GeneratedFile } from '@craft/types';

export interface SyntaxValidationError {
    file: string;
    message: string;
    line?: number;
}

export interface SyntaxValidationResult {
    valid: boolean;
    errors: SyntaxValidationError[];
}

export class SyntaxValidator {
    /**
     * Validate a generated file based on its extension.
     * - .ts  → TypeScript syntactic validation (no type-checking)
     * - .tsx → TypeScript with JSX syntactic validation (no type-checking)
     * - .json → JSON.parse validation
     * - other → no-op, always valid
     */
    validate(file: GeneratedFile): SyntaxValidationResult {
        const path = typeof file?.path === 'string' ? file.path : '';
        const content = typeof file?.content === 'string' ? file.content : '';

        if (!path) {
            return { valid: true, errors: [] };
        }

        const lowerPath = path.toLowerCase();

        if (lowerPath.endsWith('.tsx')) {
            return this.validateTypeScript(path, content, ts.ScriptKind.TSX);
        }
        if (lowerPath.endsWith('.ts')) {
            return this.validateTypeScript(path, content, ts.ScriptKind.TS);
        }
        if (lowerPath.endsWith('.json')) {
            return this.validateJSON(path, content);
        }
        return { valid: true, errors: [] };
    }

    /**
     * Validate TypeScript content using the compiler's syntactic diagnostics only.
     * No imports are resolved and no type-checking is performed.
     */
    validateTypeScript(path: string, content: string, scriptKind: ts.ScriptKind = ts.ScriptKind.TS): SyntaxValidationResult {
        const safePath = typeof path === 'string' ? path : '';
        const safeContent = typeof content === 'string' ? content : '';

        // Empty or whitespace-only content is deterministically valid.
        if (safeContent.trim().length === 0) {
            return { valid: true, errors: [] };
        }

        let syntacticDiags: readonly ts.Diagnostic[] = [];
        try {
            const sourceFile = ts.createSourceFile(
                safePath,
                safeContent,
                ts.ScriptTarget.Latest,
                /* setParentNodes */ true,
                scriptKind,
            );

            // Use the public API: create a program-less diagnostic list via the source file
            const program = ts.createProgram({
                rootNames: [safePath],
                options: { noResolve: true, skipLibCheck: true },
                host: {
                    ...ts.createCompilerHost({}),
                    getSourceFile: (fileName) =>
                        fileName === safePath ? sourceFile : undefined,
                    fileExists: (fileName) => fileName === safePath,
                    readFile: (fileName) => (fileName === safePath ? safeContent : undefined),
                },
            });
            syntacticDiags = program.getSyntacticDiagnostics(sourceFile);
        } catch {
            // Compiler host edge cases should not crash validation; report a
            // sanitized, deterministic error instead of leaking internals.
            return {
                valid: false,
                errors: [{ file: safePath, message: 'Unable to parse TypeScript source.' }],
            };
        }

        if (syntacticDiags.length === 0) {
            return { valid: true, errors: [] };
        }

        const errors: SyntaxValidationError[] = syntacticDiags.map((diag) => ({
            file: safePath,
            message: this.sanitizeMessage(
                typeof diag.messageText === 'string'
                    ? diag.messageText
                    : diag.messageText.messageText,
            ),
            line: diag.start,
        }));

        return { valid: false, errors };
    }

    /**
     * Sanitize diagnostic messages so internal stack traces or absolute paths
     * are never surfaced to callers.
     */
    private sanitizeMessage(message: string): string {
        const firstLine = (typeof message === 'string' ? message : String(message))
            .split(/\r?\n/)[0]
            .trim();
        return firstLine.length > 0 ? firstLine : 'Syntax error.';
    }

    /**
     * Validate JSON content using the native JSON parser.
     */
    validateJSON(path: string, content: string): SyntaxValidationResult {
        const safePath = typeof path === 'string' ? path : '';
        const safeContent = typeof content === 'string' ? content : '';

        if (safeContent.trim().length === 0) {
            return {
                valid: false,
                errors: [{ file: safePath, message: 'Unexpected end of JSON input.' }],
            };
        }

        try {
            JSON.parse(safeContent);
            return { valid: true, errors: [] };
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            return {
                valid: false,
                errors: [{ file: safePath, message: this.sanitizeMessage(message) }],
            };
        }
    }
}

export const syntaxValidator = new SyntaxValidator();
