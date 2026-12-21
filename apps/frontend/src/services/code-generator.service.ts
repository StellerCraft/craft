/**
 * CodeGeneratorService
 *
 * Generates customized code files from a base template family by applying
 * a CustomizationConfig. This is the implementation of the Template Generator
 * component described in the design document.
 *
 * Property 16 (design.md): For any valid template and customization config,
 * the generated code MUST include:
 *   - All customization values in config files
 *   - Stellar network environment variables
 *   - Preserved Turborepo / monorepo structure
 *   - Syntactically valid TypeScript/JSON
 *   - stellar-sdk in package.json dependencies
 *
 * Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5
 */

import type {
    CustomizationConfig,
    BrandingConfig,
    FeatureConfig,
    StellarConfig,
} from '@craft/types';
import type { GeneratedFile, GenerationResult, GenerationRequest } from '@craft/types';
import { renderEnvLocal, renderEnvExample, buildVercelEnvVars } from '@/lib/env/env-template-generator';
export { renderEnvLocal, renderEnvExample, buildVercelEnvVars };

// ── Onboarding validation ─────────────────────────────────────────────────────

export type ValidationErrorCode =
    | 'EMPTY_INPUT'
    | 'MALFORMED_INPUT'
    | 'INVALID_TEMPLATE'
    | 'INVALID_OUTPUT_PATH'
    | 'DENIED'
    | 'TIMEOUT';

export interface ValidationError {
    field: string;
    code: ValidationErrorCode;
    message: string;
}

export interface OnboardingValidationResult {
    valid: boolean;
    errors: ValidationError[];
    normalized?: {
        templateId: TemplateFamilyId;
        customization: CustomizationConfig;
        outputPath: string;
    };
}

export interface OnboardingValidationOptions {
    /** Maximum time (ms) allowed for validation work. Defaults to 5000. */
    timeoutMs?: number;
    /** Maximum number of retry attempts for transient failures. Defaults to 2. */
    maxRetries?: number;
    /** Optional authorization predicate; returning false yields a DENIED error. */
    authorize?: (request: unknown) => boolean;
}

const VALID_TEMPLATE_FAMILIES: readonly TemplateFamilyId[] = [
    'stellar-dex',
    'soroban-defi',
    'payment-gateway',
    'asset-issuance',
];

const VALID_NETWORKS = ['mainnet', 'testnet'] as const;

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SAFE_OUTPUT_PATH_RE = /^[a-zA-Z0-9._\-/]+$/;

const DEFAULT_VALIDATION_TIMEOUT_MS = 5000;
const DEFAULT_VALIDATION_MAX_RETRIES = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const lowered = value.trim().toLowerCase();
        if (lowered === 'true') return true;
        if (lowered === 'false') return false;
    }
    return fallback;
}

function normalizeOutputPath(value: unknown): string | null {
    const raw = normalizeString(value);
    if (!raw) return null;
    // Reject traversal and absolute paths; normalize separators.
    const normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
    if (normalized.startsWith('/') || normalized.includes('..')) return null;
    if (!SAFE_OUTPUT_PATH_RE.test(normalized)) return null;
    return normalized;
}

function validateCustomization(
    input: unknown,
    errors: ValidationError[]
): CustomizationConfig | null {
    if (!isPlainObject(input)) {
        errors.push({
            field: 'customization',
            code: 'MALFORMED_INPUT',
            message: 'customization must be an object',
        });
        return null;
    }

    const branding = input.branding;
    const features = input.features;
    const stellar = input.stellar;

    if (!isPlainObject(branding)) {
        errors.push({
            field: 'customization.branding',
            code: 'MALFORMED_INPUT',
            message: 'branding must be an object',
        });
    }
    if (!isPlainObject(features)) {
        errors.push({
            field: 'customization.features',
            code: 'MALFORMED_INPUT',
            message: 'features must be an object',
        });
    }
    if (!isPlainObject(stellar)) {
        errors.push({
            field: 'customization.stellar',
            code: 'MALFORMED_INPUT',
            message: 'stellar must be an object',
        });
    }
    if (errors.length > 0) return null;

    const b = branding as Record<string, unknown>;
    const f = features as Record<string, unknown>;
    const s = stellar as Record<string, unknown>;

    const appName = normalizeString(b.appName);
    if (!appName) {
        errors.push({
            field: 'customization.branding.appName',
            code: 'EMPTY_INPUT',
            message: 'appName is required',
        });
    }

    const primaryColor = normalizeString(b.primaryColor);
    if (!primaryColor || !HEX_COLOR_RE.test(primaryColor)) {
        errors.push({
            field: 'customization.branding.primaryColor',
            code: primaryColor ? 'MALFORMED_INPUT' : 'EMPTY_INPUT',
            message: 'primaryColor must be a valid hex color',
        });
    }

    const secondaryColor = normalizeString(b.secondaryColor);
    if (!secondaryColor || !HEX_COLOR_RE.test(secondaryColor)) {
        errors.push({
            field: 'customization.branding.secondaryColor',
            code: secondaryColor ? 'MALFORMED_INPUT' : 'EMPTY_INPUT',
            message: 'secondaryColor must be a valid hex color',
        });
    }

    const fontFamily = normalizeString(b.fontFamily);
    if (!fontFamily) {
        errors.push({
            field: 'customization.branding.fontFamily',
            code: 'EMPTY_INPUT',
            message: 'fontFamily is required',
        });
    }

    const network = normalizeString(s.network);
    if (!network || !(VALID_NETWORKS as readonly string[]).includes(network)) {
        errors.push({
            field: 'customization.stellar.network',
            code: network ? 'MALFORMED_INPUT' : 'EMPTY_INPUT',
            message: 'network must be "mainnet" or "testnet"',
        });
    }

    const horizonUrl = normalizeString(s.horizonUrl);
    if (!horizonUrl || !/^https?:\/\//i.test(horizonUrl)) {
        errors.push({
            field: 'customization.stellar.horizonUrl',
            code: horizonUrl ? 'MALFORMED_INPUT' : 'EMPTY_INPUT',
            message: 'horizonUrl must be a valid http(s) URL',
        });
    }

    const sorobanRpcUrlRaw = s.sorobanRpcUrl;
    let sorobanRpcUrl: string | undefined;
    if (sorobanRpcUrlRaw !== undefined && sorobanRpcUrlRaw !== null && sorobanRpcUrlRaw !== '') {
        const normalized = normalizeString(sorobanRpcUrlRaw);
        if (!normalized || !/^https?:\/\//i.test(normalized)) {
            errors.push({
                field: 'customization.stellar.sorobanRpcUrl',
                code: 'MALFORMED_INPUT',
                message: 'sorobanRpcUrl must be a valid http(s) URL',
            });
        } else {
            sorobanRpcUrl = normalized;
        }
    }

    if (errors.length > 0) return null;

    const normalizedBranding: BrandingConfig = {
        appName: appName!,
        primaryColor: primaryColor!,
        secondaryColor: secondaryColor!,
        fontFamily: fontFamily!,
    };

    const normalizedFeatures: FeatureConfig = {
        enableCharts: normalizeBoolean(f.enableCharts, false),
        enableTransactionHistory: normalizeBoolean(f.enableTransactionHistory, false),
        enableAnalytics: normalizeBoolean(f.enableAnalytics, false),
        enableNotifications: normalizeBoolean(f.enableNotifications, false),
    };

    const normalizedStellar: StellarConfig = {
        network: network as 'mainnet' | 'testnet',
        horizonUrl: horizonUrl!,
        sorobanRpcUrl,
    };

    return {
        branding: normalizedBranding,
        features: normalizedFeatures,
        stellar: normalizedStellar,
    };
}

/**
 * Strictly validate and normalize an onboarding generation request.
 * Deterministic: identical input always yields identical errors in a stable order.
 */
export function validateOnboardingRequest(
    input: unknown,
    options: OnboardingValidationOptions = {}
): OnboardingValidationResult {
    const errors: ValidationError[] = [];

    if (options.authorize && !options.authorize(input)) {
        return {
            valid: false,
            errors: [
                {
                    field: 'request',
                    code: 'DENIED',
                    message: 'Access to code generation is denied',
                },
            ],
        };
    }

    if (input === null || input === undefined) {
        return {
            valid: false,
            errors: [
                {
                    field: 'request',
                    code: 'EMPTY_INPUT',
                    message: 'request is required',
                },
            ],
        };
    }

    if (!isPlainObject(input)) {
        return {
            valid: false,
            errors: [
                {
                    field: 'request',
                    code: 'MALFORMED_INPUT',
                    message: 'request must be an object',
                },
            ],
        };
    }

    const templateIdRaw = normalizeString(input.templateId);
    if (!templateIdRaw) {
        errors.push({
            field: 'templateId',
            code: 'EMPTY_INPUT',
            message: 'templateId is required',
        });
    } else if (!(VALID_TEMPLATE_FAMILIES as readonly string[]).includes(templateIdRaw)) {
        errors.push({
            field: 'templateId',
            code: 'INVALID_TEMPLATE',
            message: `templateId must be one of: ${VALID_TEMPLATE_FAMILIES.join(', ')}`,
        });
    }

    const outputPath = normalizeOutputPath(input.outputPath);
    if (!outputPath) {
        errors.push({
            field: 'outputPath',
            code: input.outputPath === undefined || input.outputPath === null || input.outputPath === ''
                ? 'EMPTY_INPUT'
                : 'INVALID_OUTPUT_PATH',
            message: 'outputPath must be a safe relative path',
        });
    }

    const customization = validateCustomization(input.customization, errors);

    if (errors.length > 0 || !customization || !templateIdRaw || !outputPath) {
        return { valid: false, errors };
    }

    return {
        valid: true,
        errors: [],
        normalized: {
            templateId: templateIdRaw as TemplateFamilyId,
            customization,
            outputPath,
        },
    };
}
=======

// ── Network constants ─────────────────────────────────────────────────────────

export const NETWORK_PASSPHRASE: Record<'mainnet' | 'testnet', string> = {
    mainnet: 'Public Global Stellar Network ; September 2015',
    testnet: 'Test SDF Network ; September 2015',
};

export const DEFAULT_HORIZON_URL: Record<'mainnet' | 'testnet', string> = {
    mainnet: 'https://horizon.stellar.org',
    testnet: 'https://horizon-testnet.stellar.org',
};

export const DEFAULT_SOROBAN_RPC_URL: Record<'mainnet' | 'testnet', string> = {
    mainnet: 'https://soroban.stellar.org',
    testnet: 'https://soroban-testnet.stellar.org',
};

// ── Template families ─────────────────────────────────────────────────────────

export type TemplateFamilyId =
    | 'stellar-dex'
    | 'soroban-defi'
    | 'payment-gateway'
    | 'asset-issuance';

// ── Generator ─────────────────────────────────────────────────────────────────

export class CodeGeneratorService {
    private readonly inFlight = new Map<string, Promise<GenerationResult>>();

    /**
     * Generate all files for a given template + customization.
     * Returns a GenerationResult with the full file tree.
     */
    generate(request: GenerationRequest & { templateFamily: TemplateFamilyId }): GenerationResult {
        const { templateFamily, customization } = request;

        try {
            // Always include these files for every template family
            const baseFiles: GeneratedFile[] = [
                this.generateConfigFile(templateFamily, customization),
                this.generateEnvFile(templateFamily, customization),
                this.generateEnvExample(templateFamily, customization),
                this.generatePackageJson(templateFamily, customization),
                this.generateFeatureFlagsFile(templateFamily, customization),
            ];
            // Add family-specific files
            const familyFiles = this.generateFamilySpecificFiles(templateFamily, customization);
            const files = [...baseFiles, ...familyFiles];
            return { success: true, generatedFiles: files, errors: [] };
        } catch (err: any) {
            return {
                success: false,
                generatedFiles: [],
                errors: [{ file: 'unknown', message: err?.message ?? String(err), severity: 'error' }],
            };
        }
    }

    /**
     * Validate and generate from an untrusted onboarding payload.
     * Handles empty/malformed input, denied access, timeouts, and retries
     * without duplicating work for concurrent identical requests.
     */
    async generateFromOnboarding(
        input: unknown,
        options: OnboardingValidationOptions = {}
    ): Promise<GenerationResult> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS;
        const maxRetries = options.maxRetries ?? DEFAULT_VALIDATION_MAX_RETRIES;

        const validation = validateOnboardingRequest(input, options);
        if (!validation.valid || !validation.normalized) {
            return {
                success: false,
                generatedFiles: [],
                errors: validation.errors.map((e) => ({
                    file: e.field,
                    message: `${e.code}: ${e.message}`,
                    severity: 'error' as const,
                })),
            };
        }

        const { templateId, customization, outputPath } = validation.normalized;
        const dedupeKey = JSON.stringify({ templateId, customization, outputPath });

        const existing = this.inFlight.get(dedupeKey);
        if (existing) {
            return existing;
        }

        const work = this.runWithTimeoutAndRetry(
            () =>
                this.generate({
                    templateFamily: templateId,
                    customization,
                    outputPath,
                } as GenerationRequest & { templateFamily: TemplateFamilyId }),
            timeoutMs,
            maxRetries
        ).finally(() => {
            this.inFlight.delete(dedupeKey);
        });

        this.inFlight.set(dedupeKey, work);
        return work;
    }

    private async runWithTimeoutAndRetry(
        task: () => GenerationResult,
        timeoutMs: number,
        maxRetries: number
    ): Promise<GenerationResult> {
        let lastError: ValidationError | null = null;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const result = await this.withTimeout(
                    Promise.resolve().then(task),
                    timeoutMs
                );
                if (result.success) return result;
                // Deterministic generation failure: do not retry.
                return result;
            } catch (err: any) {
                if (err && err.__timeout) {
                    lastError = {
                        field: 'request',
                        code: 'TIMEOUT',
                        message: `Generation timed out after ${timeoutMs}ms`,
                    };
                    continue;
                }
                return {
                    success: false,
                    generatedFiles: [],
                    errors: [
                        {
                            file: 'unknown',
                            message: err?.message ?? String(err),
                            severity: 'error',
                        },
                    ],
                };
            }
        }

        return {
            success: false,
            generatedFiles: [],
            errors: [
                {
                    file: lastError?.field ?? 'request',
                    message: `${lastError?.code ?? 'TIMEOUT'}: ${lastError?.message ?? 'Generation timed out'}`,
                    severity: 'error',
                },
            ],
        };
    }

    private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            return promise;
        }
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                const err: any = new Error(`Timed out after ${timeoutMs}ms`);
                err.__timeout = true;
                reject(err);
            }, timeoutMs);
            promise.then(
                (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                (err) => {
                    clearTimeout(timer);
                    reject(err);
                }
            );
        });
    }

    // ── Config file ───────────────────────────────────────────────────────────

    generateConfigFile(family: TemplateFamilyId, cfg: CustomizationConfig): GeneratedFile {
        const { branding, features, stellar } = cfg;
        const passphrase = NETWORK_PASSPHRASE[stellar.network];
        const sorobanRpcUrl = stellar.sorobanRpcUrl || DEFAULT_SOROBAN_RPC_URL[stellar.network];

        const sorobanLine = stellar.sorobanRpcUrl || family === 'soroban-defi'
            ? `        sorobanRpcUrl: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || '${sorobanRpcUrl}',\n`
            : '';

        const content = `// Auto-generated by CRAFT Platform
// Template: ${family}

export const config = {
    branding: {
        appName: process.env.NEXT_PUBLIC_APP_NAME || '${this.escapeStr(branding.appName)}',
        primaryColor: process.env.NEXT_PUBLIC_PRIMARY_COLOR || '${branding.primaryColor}',
        secondaryColor: process.env.NEXT_PUBLIC_SECONDARY_COLOR || '${branding.secondaryColor}',
        fontFamily: process.env.NEXT_PUBLIC_FONT_FAMILY || '${this.escapeStr(branding.fontFamily)}',
    },
    stellar: {
        network: process.env.NEXT_PUBLIC_STELLAR_NETWORK as 'mainnet' | 'testnet' || '${stellar.network}',
        horizonUrl: process.env.NEXT_PUBLIC_HORIZON_URL || '${stellar.horizonUrl}',
${sorobanLine}        networkPassphrase: process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE || '${passphrase}',
    },
    features: {
        enableCharts: process.env.NEXT_PUBLIC_ENABLE_CHARTS === 'true' || ${features.enableCharts},
        enableTransactionHistory: process.env.NEXT_PUBLIC_ENABLE_TRANSACTION_HISTORY === 'true' || ${features.enableTransactionHistory},
        enableAnalytics: process.env.NEXT_PUBLIC_ENABLE_ANALYTICS === 'true' || ${features.enableAnalytics},
        enableNotifications: process.env.NEXT_PUBLIC_ENABLE_NOTIFICATIONS === 'true' || ${features.enableNotifications},
    },
} as const;

export default config;
`;

        return { path: 'src/lib/config.ts', content, type: 'config' };
    }

    // ── .env files ────────────────────────────────────────────────────────────

    generateEnvFile(family: TemplateFamilyId, cfg: CustomizationConfig): GeneratedFile {
        return { path: '.env.local', content: renderEnvLocal(family, cfg), type: 'config' };
    }

    generateEnvExample(family: TemplateFamilyId, cfg: CustomizationConfig): GeneratedFile {
        return { path: '.env.example', content: renderEnvExample(family, cfg), type: 'config' };
    }

    // ── Feature flags file ────────────────────────────────────────────────────

    generateFeatureFlagsFile(family: TemplateFamilyId, cfg: CustomizationConfig): GeneratedFile {
        return {
            path: 'src/lib/feature-flags.ts',
            content: generateFeatureFlagsFile(family, cfg.features),
            type: 'config',
        };
    }

    // ── Branding CSS file ─────────────────────────────────────────────────────

    generateBrandingCssFile(cfg: CustomizationConfig): GeneratedFile {
        return {
            path: 'src/app/branding.css',
            content: generateBrandingCss(cfg.branding),
            type: 'config',
        };
    }

    // ── package.json ──────────────────────────────────────────────────────────

    generatePackageJson(family: TemplateFamilyId, cfg: CustomizationConfig): GeneratedFile {
        const pkg: Record<string, any> = {
            name: `${family}-app`,
            version: '0.1.0',
            private: true,
            scripts: {
                dev: 'next dev',
                build: 'next build',
                start: 'next start',
                lint: 'next lint',
            },
            dependencies: {
                next: '14.0.4',
                react: '^18.2.0',
                'react-dom': '^18.2.0',
                'stellar-sdk': '^11.2.2',
            },
            devDependencies: {
                '@types/node': '^20.10.6',
                '@types/react': '^18.2.45',
                typescript: '^5.3.3',
            },
        };

        // Soroban templates need the Soroban client
        if (family === 'soroban-defi') {
            pkg.dependencies['@stellar/stellar-sdk'] = '^11.2.2';
        }

        return {
            path: 'package.json',
            content: JSON.stringify(pkg, null, 2) + '\n',
            type: 'config',
        };
    }

    // ── Family-specific files ─────────────────────────────────────────────────

    private generateFamilySpecificFiles(
        family: TemplateFamilyId,
        cfg: CustomizationConfig
    ): GeneratedFile[] {
        switch (family) {
            case 'stellar-dex':
                return this.generateDexFiles(cfg);
            case 'soroban-defi':
                return this.generateSorobanFiles(cfg);
            case 'payment-gateway':
                return this.generatePaymentFiles(cfg);
            case 'asset-issuance':
                return this.generateAssetIssuanceFiles(cfg);
        }
    }

    private generateDexFiles(cfg: CustomizationConfig): GeneratedFile[] {
        return [
            {
                path: 'src/lib/stellar.ts',
                content: this.stellarClientTemplate(cfg.stellar, false),
                type: 'code',
            },
        ];
    }

    private generateSorobanFiles(cfg: CustomizationConfig): GeneratedFile[] {
        return [
            {
                path: 'src/lib/stellar.ts',
                content: this.stellarClientTemplate(cfg.stellar, true),
                type: 'code',
            },
            {
                path: 'src/lib/soroban.ts',
                content: this.sorobanClientTemplate(cfg.stellar),
                type: 'code',
            },
        ];
    }

    private generatePaymentFiles(cfg: CustomizationConfig): GeneratedFile[] {
        return [
            {
                path: 'src/lib/stellar.ts',
                content: this.stellarClientTemplate(cfg.stellar, false),
                type: 'code',
            },
            {
                path: 'src/lib/payment.ts',
                content: this.paymentTemplate(cfg),
                type: 'code',
            },
        ];
    }

    private generateAssetIssuanceFiles(cfg: CustomizationConfig): GeneratedFile[] {
        return [
            {
                path: 'src/lib/stellar.ts',
                content: this.stellarClientTemplate(cfg.stellar, false),
                type: 'code',
            },
            {
                path: 'src/lib/asset.ts',
                content: this.assetIssuanceTemplate(cfg),
                type: 'code',
            },
        ];
    }

    // ── Code templates ────────────────────────────────────────────────────────

    private stellarClientTemplate(stellar: StellarConfig, includeSoroban: boolean): string {
        const sorobanImport = includeSoroban
            ? `import { SorobanRpc } from 'stellar-sdk';\n`
            : '';
        const sorobanExport = includeSoroban
            ? `\nexport const sorobanServer = new SorobanRpc.Server(config.stellar.sorobanRpcUrl!);\n`
            : '';

        return `// Auto-generated by CRAFT Platform
import * as StellarSdk from 'stellar-sdk';
${sorobanImport}import { config } from './config';

export const server = new StellarSdk.Server(config.stellar.horizonUrl);
export const networkPassphrase = config.stellar.networkPassphrase;
${sorobanExport}
export async function loadAccount(publicKey: string) {
    try {
        return await server.loadAccount(publicKey);
    } catch (error) {
        throw new Error(\`Failed to load account: \${error}\`);
    }
}

export async function getAccountBalance(publicKey: string) {
    const account = await loadAccount(publicKey);
    return account.balances;
}

export async function submitTransaction(transaction: StellarSdk.Transaction) {
    try {
        return await server.submitTransaction(transaction);
    } catch (error) {
        throw new Error(\`Failed to submit transaction: \${error}\`);
    }
}
`;
    }

    private sorobanClientTemplate(stellar: StellarConfig): string {
        return `// Auto-generated by CRAFT Platform — Soroban RPC client
import { SorobanRpc, Contract } from 'stellar-sdk';
import { config } from './config';

export const sorobanServer = new SorobanRpc.Server(
    config.stellar.sorobanRpcUrl!
);

export async function invokeContract(
    contractId: string,
    method: string,
    args: any[]
): Promise<any> {
    try {
        const contract = new Contract(contractId);
        const tx = contract.call(method, ...args);
        return await sorobanServer.simulateTransaction(tx as any);
    } catch (error) {
        throw new Error(\`Contract invocation failed: \${error}\`);
    }
}
`;
    }

    private paymentTemplate(cfg: CustomizationConfig): string {
        return `// Auto-generated by CRAFT Platform — Payment Gateway
import * as StellarSdk from 'stellar-sdk';
import { server, networkPassphrase } from './stellar';

export interface PaymentRequest {
    destination: string;
    amount: string;
    asset: StellarSdk.Asset;
    memo?: string;
}

export const PAYMENT_DECIMALS = 7;
const PAYMENT_SCALE = 10n ** BigInt(PAYMENT_DECIMALS);
const MAX_PAYMENT_STROOPS = 9223372036854775807n;

export function validatePaymentAmount(amount: unknown): string {
    if (typeof amount !== 'string' || amount.length === 0) {
        throw new Error('Payment amount must be a non-empty string');
    }
    if (!/^\\d+(?:\\.\\d+)?$/.test(amount)) {
        throw new Error('Payment amount must be a positive decimal');
    }

    const [wholePart, fractionalPart = ''] = amount.split('.');
    if (fractionalPart.length > PAYMENT_DECIMALS) {
        throw new Error('Payment amount supports at most ' + PAYMENT_DECIMALS + ' decimal places');
    }

    const normalizedWholePart = wholePart.replace(/^0+(?=\\d)/, '');
    if (normalizedWholePart.length > 12) {
        throw new Error('Payment amount exceeds the supported range');
    }
    const stroops =
        BigInt(normalizedWholePart) * PAYMENT_SCALE +
        BigInt(fractionalPart.padEnd(PAYMENT_DECIMALS, '0') || '0');
    if (stroops === 0n) {
        throw new Error('Payment amount must be greater than zero');
    }
    if (stroops > MAX_PAYMENT_STROOPS) {
        throw new Error('Payment amount exceeds the supported range');
    }
    return amount;
}

export const MAX_MEMO_BYTES = 28;
const memoEncoder = new TextEncoder();

export function validateMemo(memo: unknown): string | undefined {
    if (memo === undefined) {
        return undefined;
    }
    if (typeof memo !== 'string') {
        throw new Error('Memo must be a string');
    }
    if (memo.length === 0) {
        return undefined;
    }
    if (memoEncoder.encode(memo).length > MAX_MEMO_BYTES) {
        throw new Error('Memo must be at most ' + MAX_MEMO_BYTES + ' UTF-8 bytes');
    }
    return memo;
}

export async function sendPayment(
    sourceKeypair: StellarSdk.Keypair,
    request: PaymentRequest
): Promise<StellarSdk.Horizon.HorizonApi.SubmitTransactionResponse> {
    // Validate before network I/O so invalid payments fail deterministically.
    const amount = validatePaymentAmount(request.amount);
    const memo = validateMemo(request.memo);
    const account = await server.loadAccount(sourceKeypair.publicKey());
    const builder = new StellarSdk.TransactionBuilder(account, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase,
    })
        .addOperation(
            StellarSdk.Operation.payment({
                destination: request.destination,
                asset: request.asset,
                amount,
            })
        )
        .setTimeout(30);

    if (memo !== undefined) {
        builder.addMemo(StellarSdk.Memo.text(memo));
    }

    const tx = builder.build();
    tx.sign(sourceKeypair);
    return server.submitTransaction(tx);
}
`;
    }

    private assetIssuanceTemplate(cfg: CustomizationConfig): string {
        return `// Auto-generated by CRAFT Platform — Asset Issuance
import * as StellarSdk from 'stellar-sdk';
import { server, networkPassphrase } from './stellar';

export async function issueAsset(
    issuerKeypair: StellarSdk.Keypair,
    assetCode: string,
    distributorPublicKey: string,
    amount: string
): Promise<StellarSdk.Horizon.HorizonApi.SubmitTransactionResponse> {
    const asset = new StellarSdk.Asset(assetCode, issuerKeypair.publicKey());
    const account = await server.loadAccount(issuerKeypair.publicKey());

    const tx = new StellarSdk.TransactionBuilder(account, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase,
    })
        .addOperation(
            StellarSdk.Operation.payment({
                destination: distributorPublicKey,
                asset,
                amount,
            })
        )
        .setTimeout(30)
        .build();

    tx.sign(issuerKeypair);
    return server.submitTransaction(tx);
}
`;
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private escapeStr(s: string): string {
        return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    }
}

export const codeGeneratorService = new CodeGeneratorService();
