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
     * - .json → JSON.parse validation
     * - other → no-op, always valid
     */
    validate(file: GeneratedFile): SyntaxValidationResult {
        const path = typeof file?.path === 'string' ? file.path : '';
        const content = typeof file?.content === 'string' ? file.content : '';
        const normalizedPath = path.toLowerCase();

        if (normalizedPath.endsWith('.tsx')) {
            return this.validateTypeScript(path, content, ts.ScriptKind.TSX);
        }
        if (normalizedPath.endsWith('.ts')) {
            return this.validateTypeScript(path, content, ts.ScriptKind.TS);
        }
        if (normalizedPath.endsWith('.json')) {
            return this.validateJSON(path, content);
        }
        return { valid: true, errors: [] };
    }

    /**
     * Validate TypeScript/TSX content using the compiler's syntactic diagnostics only.
     * No imports are resolved and no type-checking is performed.
     */
    validateTypeScript(
        path: string,
        content: string,
        scriptKind: ts.ScriptKind = ts.ScriptKind.TS,
    ): SyntaxValidationResult {
        if (typeof content !== 'string' || content.trim().length === 0) {
            return { valid: true, errors: [] };
        }

        const sourceFile = ts.createSourceFile(
            path,
            content,
            ts.ScriptTarget.Latest,
            /* setParentNodes */ true,
            scriptKind,
        );

        // Use the public API: create a program-less diagnostic list via the source file
        const syntacticDiags: readonly ts.Diagnostic[] = (() => {
            // ts.createProgram is heavy; instead use the internal diagnostics attached
            // to the source file during parsing (available via the public API below).
            const program = ts.createProgram({
                rootNames: [path],
                options: { noResolve: true, skipLibCheck: true },
                host: {
                    ...ts.createCompilerHost({}),
                    getSourceFile: (fileName) =>
                        fileName === path ? sourceFile : undefined,
                    fileExists: (fileName) => fileName === path,
                    readFile: (fileName) => (fileName === path ? content : undefined),
                },
            });
            return program.getSyntacticDiagnostics(sourceFile);
        })();

        if (syntacticDiags.length === 0) {
            return { valid: true, errors: [] };
        }

        const errors: SyntaxValidationError[] = syntacticDiags.map((diag) => ({
            file: path,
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
     * Validate JSON content using the native JSON parser.
     */
    validateJSON(path: string, content: string): SyntaxValidationResult {
        if (typeof content !== 'string' || content.trim().length === 0) {
            return { valid: true, errors: [] };
        }
        try {
            JSON.parse(content);
            return { valid: true, errors: [] };
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            return {
                valid: false,
                errors: [{ file: path, message: this.sanitizeMessage(message) }],
            };
        }
    }

    /**
     * Normalize diagnostic messages so internal compiler details and
     * potentially sensitive source snippets are never surfaced verbatim.
     */
    private sanitizeMessage(message: string): string {
        const firstLine = (message ?? '').split(/\r?\n/)[0] ?? '';
        const trimmed = firstLine.trim();
        if (trimmed.length === 0) {
            return 'Syntax error';
        }
        return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
    }
}

export const syntaxValidator = new SyntaxValidator();
