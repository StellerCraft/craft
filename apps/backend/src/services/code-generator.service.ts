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
 * For the Soroban DeFi contract-address injection contract, see
 * [templates/soroban-defi/README.md](../../../../templates/soroban-defi/README.md#contract-address-injection).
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
import { generateFeatureFlagsFile } from '@/lib/features/feature-flag-generator';
import { generateBrandingCss } from '@/lib/branding/branding-replacer';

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

// ── Cancellation ──────────────────────────────────────────────────────────────

/**
 * Typed error thrown when a generation run is cancelled via an AbortSignal.
 * Callers can distinguish cancellation from genuine generation failures by
 * checking `err instanceof GenerationAbortedError` (or `err.name === 'AbortError'`).
 */
export class GenerationAbortedError extends Error {
    readonly code = 'GENERATION_ABORTED' as const;

    constructor(message = 'Code generation was cancelled') {
        super(message);
        this.name = 'AbortError';
    }
}

export interface GenerateOptions {
    /** Optional signal used to cancel an in-flight generation run. */
    signal?: AbortSignal;
}

// ── Generator ─────────────────────────────────────────────────────────────────

export class CodeGeneratorService {
    /**
     * Generate all files for a given template + customization.
     * Returns a GenerationResult with the full file tree.
     *
     * Cancellation: pass `options.signal` to abort a run. The signal is checked
     * before and after every generation step; when aborted, a
     * `GenerationAbortedError` is thrown and any partial work is discarded so
     * that a subsequent retry starts from a clean state.
     */
    generate(
        request: GenerationRequest & { templateFamily: TemplateFamilyId },
        options: GenerateOptions = {}
    ): GenerationResult {
        const { templateFamily, customization } = request;
        const { signal } = options;

        // Fail fast if the caller already cancelled before we start.
        this.throwIfAborted(signal);

        // Collect into a local array only; nothing is retained on the instance,
        // so an abort mid-flight leaves no partial state behind.
        const files: GeneratedFile[] = [];

        try {
            const steps: Array<() => GeneratedFile> = [
                () => this.generateConfigFile(templateFamily, customization),
                () => this.generateEnvFile(templateFamily, customization),
                () => this.generateEnvExample(templateFamily, customization),
                () => this.generatePackageJson(templateFamily, customization),
                () => this.generateFeatureFlagsFile(templateFamily, customization),
            ];

            for (const step of steps) {
                this.throwIfAborted(signal);
                files.push(step());
                this.throwIfAborted(signal);
            }

            // Add family-specific files
            this.throwIfAborted(signal);
            const familyFiles = this.generateFamilySpecificFiles(templateFamily, customization);
            this.throwIfAborted(signal);
            files.push(...familyFiles);

            return { success: true, generatedFiles: files, errors: [] };
        } catch (err: any) {
            // Cancellation must propagate as a typed abort error rather than
            // being swallowed into a generic failure result.
            if (err instanceof GenerationAbortedError || err?.name === 'AbortError') {
                throw err instanceof GenerationAbortedError
                    ? err
                    : new GenerationAbortedError(err?.message);
            }
            return {
                success: false,
                generatedFiles: [],
                errors: [{ file: 'unknown', message: err?.message ?? String(err), severity: 'error' }],
            };
        }
    }

    private throwIfAborted(signal?: AbortSignal): void {
        if (signal?.aborted) {
            throw new GenerationAbortedError();
        }
    }
=======

    // ── Config file ───────────────────────────────────────────────────────────

    generateConfigFile(family: TemplateFamilyId, cfg: CustomizationConfig): GeneratedFile {
        const { branding, features, stellar } = cfg;
        const passphrase = NETWORK_PASSPHRASE[stellar.network];

        const sorobanLine = stellar.sorobanRpcUrl
            ? `        sorobanRpcUrl: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || '${stellar.sorobanRpcUrl}',\n`
            : family === 'soroban-defi'
            ? `        sorobanRpcUrl: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',\n`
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
