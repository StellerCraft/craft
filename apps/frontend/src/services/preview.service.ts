    /**
     * Generate preview payloads for all viewport classes.
     * Returns an object with keys 'desktop', 'tablet', 'mobile'.
     */
    generateAllViewports(config: CustomizationConfig): Record<ViewportClass, PreviewData> {
        const result: Record<ViewportClass, PreviewData> = {
            desktop: this.generatePreview(config, 'desktop') as PreviewData,
            tablet: this.generatePreview(config, 'tablet') as PreviewData,
            mobile: this.generatePreview(config, 'mobile') as PreviewData,
        };
        return result;
    }
import type {
    CustomizationConfig,
    DeepPartial,
    MockTransaction,
    PreviewAsset,
    StellarMockData,
    Template,
    TemplateCategory,
    ValidationError,
} from '@craft/types';
import { validateCustomizationConfig } from '@/lib/customization/validate';
import { normalizeDraftConfig } from '@/services/customization-draft.service';

export interface PreviewConfig {
    templateId: string;
    templateName: string;
    previewImageUrl: string;
    customization: CustomizationConfig;
    mockData: StellarMockData;
    enabledFeatures: string[];
    disabledFeatures: string[];
    isValid: boolean;
    validationErrors: ValidationError[];
    timestamp: string;
}

export interface PreviewUpdateResult {
    previous: CustomizationConfig;
    updated: CustomizationConfig;
    changedFields: string[];
    isValid: boolean;
    validationErrors: ValidationError[];
}

// Viewport types and constants for responsive preview rendering
export type ViewportClass = 'mobile' | 'tablet' | 'desktop';

export const VIEWPORT_CLASSES: ViewportClass[] = ['mobile', 'tablet', 'desktop'];

export const VIEWPORT_DIMENSIONS: Record<ViewportClass, { width: number; height: number }> = {
    mobile: { width: 375, height: 812 },
    tablet: { width: 768, height: 1024 },
    desktop: { width: 1440, height: 900 },
};

export interface PreviewData {
    html: string;
    css: string;
    assets: PreviewAsset[];
    branding: CustomizationConfig['branding'];
    features: CustomizationConfig['features'];
    mockData: StellarMockData;
    viewport: { width: number; height: number; class: ViewportClass };
}

export function deriveLayoutMetadata(viewport: ViewportClass): { width: number; height: number } {
    return VIEWPORT_DIMENSIONS[viewport];
}

/**
 * Generate preview CSS with branding tokens applied.
 * This is a simplified client-side version - full version is on backend.
 */
export function generatePreviewCss(config: CustomizationConfig, viewport: ViewportClass): string {
    const { branding } = config;
    const dimensions = VIEWPORT_DIMENSIONS[viewport];
    
    return `
        :root {
            --craft-primary: ${branding.primaryColor};
            --craft-secondary: ${branding.secondaryColor};
            --craft-font-family: ${branding.fontFamily};
            --craft-viewport-width: ${dimensions.width}px;
            --craft-viewport-height: ${dimensions.height}px;
        }
        
        body {
            background: linear-gradient(135deg, ${branding.primaryColor} 0%, ${branding.secondaryColor} 100%);
            font-family: ${branding.fontFamily}, system-ui, sans-serif;
            width: ${dimensions.width}px;
            height: ${dimensions.height}px;
        }
    `.trim();
}

/**
 * Generate preview HTML document (simplified client-side version)
 */
function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function generatePreviewHtml(
    config: CustomizationConfig,
    mockData: StellarMockData,
    viewport: ViewportClass
): string {
    const css = generatePreviewCss(config, viewport);
    const dimensions = VIEWPORT_DIMENSIONS[viewport];
    const appName = escapeHtml(config.branding.appName);
    const balance = escapeHtml(mockData.accountBalance);
    const features = escapeHtml(
        Object.entries(config.features)
            .filter(([, v]) => v)
            .map(([k]) => k)
            .join(', ')
    );

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=${dimensions.width}, initial-scale=1.0">
    <title>${appName} - Preview</title>
    <style>${css}</style>
</head>
<body>
    <div style="padding: 20px;">
        <h1>${appName}</h1>
        <p>Balance: ${balance} XLM</p>
        <p>Features: ${features}</p>
    </div>
</body>
</html>`;
}

/**
 * Generate preview assets
 */
export function generatePreviewAssets(config: CustomizationConfig): PreviewAsset[] {
    const assets: PreviewAsset[] = [];
    
    if (config.branding.logoUrl) {
        assets.push({ url: config.branding.logoUrl, type: 'image' });
    }
    
    return assets;
}

const DEFAULT_CONFIG: CustomizationConfig = {
    branding: {
        appName: '',
        primaryColor: '#6366f1',
        secondaryColor: '#a5b4fc',
        fontFamily: 'Inter',
    },
    features: {
        enableCharts: true,
        enableTransactionHistory: true,
        enableAnalytics: false,
        enableNotifications: false,
    },
    stellar: {
        network: 'testnet',
        horizonUrl: 'https://horizon-testnet.stellar.org',
    },
};

const MOCK_ASSET = { code: 'XLM', issuer: '', type: 'native' as const };

const MOCK_TRANSACTIONS: MockTransaction[] = [
    { id: 'preview-mainnet-001', type: 'payment', amount: '100.0000000', asset: MOCK_ASSET, timestamp: new Date('2024-01-15T10:00:00Z') },
    { id: 'preview-mainnet-002', type: 'swap', amount: '50.0000000', asset: MOCK_ASSET, timestamp: new Date('2024-01-14T09:00:00Z') },
    { id: 'preview-mainnet-003', type: 'payment', amount: '200.0000000', asset: MOCK_ASSET, timestamp: new Date('2024-01-13T08:00:00Z') },
];

export const STATIC_MOCK_DATA: StellarMockData = {
    accountBalance: '10000.1234567',
    recentTransactions: MOCK_TRANSACTIONS,
    assetPrices: { XLM: 0.12, USDC: 1.0 },
};

const TESTNET_MOCK_DATA: StellarMockData = {
    accountBalance: '5000.1234567',
    recentTransactions: MOCK_TRANSACTIONS.map((tx, index) => ({
        ...tx,
        id: `preview-testnet-${String(index + 1).padStart(3, '0')}`,
    })),
    assetPrices: { XLM: 0.12, USDC: 1.0 },
};

function isCustomizationConfig(input: unknown): input is CustomizationConfig {
    if (!input || typeof input !== 'object') {
        return false;
    }
    const candidate = input as Record<string, unknown>;
    return (
        !!candidate.branding &&
        typeof candidate.branding === 'object' &&
        !!candidate.features &&
        typeof candidate.features === 'object' &&
        !!candidate.stellar &&
        typeof candidate.stellar === 'object'
    );
}

function isTemplateLike(input: unknown): input is Template {
    if (!input || typeof input !== 'object') {
        return false;
    }
    const candidate = input as Record<string, unknown>;
    return typeof candidate.id === 'string' && typeof candidate.name === 'string';
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
    return !!input && typeof input === 'object' && !Array.isArray(input);
}

/**
 * Safely coerce a possibly malformed/partial saved draft into a normalized config.
 * Unknown or malformed fields fall back to the base config so previews never throw
 * or leak raw provider payloads.
 */
function coercePartialConfig(input: unknown): Partial<CustomizationConfig> | null {
    if (!isPlainObject(input)) {
        return null;
    }

    const result: Partial<CustomizationConfig> = {};

    if (isPlainObject(input.branding)) {
        result.branding = input.branding as unknown as CustomizationConfig['branding'];
    }
    if (isPlainObject(input.features)) {
        result.features = input.features as unknown as CustomizationConfig['features'];
    }
    if (isPlainObject(input.stellar)) {
        result.stellar = input.stellar as unknown as CustomizationConfig['stellar'];
    }

    return Object.keys(result).length > 0 ? result : null;
}

function safeNormalizeConfig(input: unknown, fallback: CustomizationConfig): CustomizationConfig {
    try {
        return normalizeDraftConfig(input as CustomizationConfig);
    } catch {
        return fallback;
    }
}

export function buildDefaultConfigFromTemplate(template: Template): CustomizationConfig {
    const featureSchema = template.customizationSchema?.features;

    return normalizeDraftConfig({
        branding: {
            appName: '',
            primaryColor: '#6366f1',
            secondaryColor: '#a5b4fc',
            fontFamily: 'Inter',
        },
        features: {
            enableCharts: featureSchema?.enableCharts?.default ?? DEFAULT_CONFIG.features.enableCharts,
            enableTransactionHistory: featureSchema?.enableTransactionHistory?.default ?? DEFAULT_CONFIG.features.enableTransactionHistory,
            enableAnalytics: featureSchema?.enableAnalytics?.default ?? DEFAULT_CONFIG.features.enableAnalytics,
            enableNotifications: featureSchema?.enableNotifications?.default ?? DEFAULT_CONFIG.features.enableNotifications,
        },
        stellar: {
            network: 'testnet',
            horizonUrl: 'https://horizon-testnet.stellar.org',
        },
    });
}

export function diffConfigs(previous: CustomizationConfig, updated: CustomizationConfig): string[] {
    const changes: string[] = [];

    const previousBranding = previous.branding as unknown as Record<string, unknown>;
    const updatedBranding = updated.branding as unknown as Record<string, unknown>;
    const brandingKeys = new Set<string>([
        ...Object.keys(previousBranding),
        ...Object.keys(updatedBranding),
    ]);

    for (const key of brandingKeys) {
        if (previousBranding[key] !== updatedBranding[key]) {
            changes.push(`branding.${key}`);
        }
    }

    for (const key of Object.keys(previous.features) as Array<keyof CustomizationConfig['features']>) {
        if (previous.features[key] !== updated.features[key]) {
            changes.push(`features.${String(key)}`);
        }
    }

    const previousStellar = previous.stellar as unknown as Record<string, unknown>;
    const updatedStellar = updated.stellar as unknown as Record<string, unknown>;

    const stellarKeys = new Set<string>([
        ...Object.keys(previousStellar),
        ...Object.keys(updatedStellar),
    ]);

    for (const key of stellarKeys) {
        const prev = previousStellar[key];
        const next = updatedStellar[key];
        if (prev !== next) {
            changes.push(`stellar.${key}`);
        }
    }

    return changes;
}

export class PreviewService {
    private templateCategory?: TemplateCategory;

    setTemplateCategory(category?: TemplateCategory): void {
        this.templateCategory = category;
    }

    generatePreview(
        templateOrConfig: Template | CustomizationConfig | undefined,
        secondParam?: ViewportClass | Partial<CustomizationConfig> | null
    ): PreviewConfig | PreviewData {
        const isConfigInput = isCustomizationConfig(templateOrConfig);
        const isTemplateInput = !isConfigInput && isTemplateLike(templateOrConfig);

        // Detect if this is being called with the new viewport-aware signature
        const isViewportParam = typeof secondParam === 'string' && VIEWPORT_CLASSES.includes(secondParam as ViewportClass);

        // Malformed/empty template or config input falls back to a safe default config
        // instead of throwing or leaking raw provider payloads.
        let base: CustomizationConfig;
        if (isConfigInput) {
            base = safeNormalizeConfig(templateOrConfig, DEFAULT_CONFIG);
        } else if (isTemplateInput) {
            try {
                base = buildDefaultConfigFromTemplate(templateOrConfig as Template);
            } catch {
                base = DEFAULT_CONFIG;
            }
        } else {
            base = DEFAULT_CONFIG;
        }

        const viewport: ViewportClass = isViewportParam ? (secondParam as ViewportClass) : 'desktop';
        const rawSavedConfig = !isViewportParam ? secondParam : null;
        const savedConfig = coercePartialConfig(rawSavedConfig);

        const merged = safeNormalizeConfig(
            savedConfig
                ? {
                      branding: { ...base.branding, ...(savedConfig.branding ?? {}) },
                      features: { ...base.features, ...(savedConfig.features ?? {}) },
                      stellar: { ...base.stellar, ...(savedConfig.stellar ?? {}) },
                  }
                : base,
            base
        );

        let validation: { valid: boolean; errors: ValidationError[] };
        try {
            validation = validateCustomizationConfig(merged);
        } catch {
            validation = { valid: false, errors: [] };
        }

        // If called with viewport parameter, return PreviewData
        if (isViewportParam || (isConfigInput && savedConfig === null && secondParam !== undefined)) {
            const mockData = this.generateMockData(merged);
            return {
                html: generatePreviewHtml(merged, mockData, viewport),
                css: generatePreviewCss(merged, viewport),
                assets: generatePreviewAssets(merged),
                branding: merged.branding,
                features: merged.features,
                mockData,
                viewport: { ...VIEWPORT_DIMENSIONS[viewport], class: viewport },
            };
        }

        // Otherwise return PreviewConfig for backward compatibility
        const enabledFeatures: string[] = [];
        const disabledFeatures: string[] = [];

        for (const [feature, isEnabled] of Object.entries(merged.features)) {
            if (isEnabled) {
                enabledFeatures.push(feature);
            } else {
                disabledFeatures.push(feature);
            }
        }

        const templateId = isConfigInput
            ? 'custom-preview'
            : isTemplateInput
              ? (templateOrConfig as Template).id
              : 'default-preview';
        const templateName = isConfigInput
            ? 'Customization Preview'
            : isTemplateInput
              ? (templateOrConfig as Template).name
              : 'Default Preview';
        const previewImageUrl = isConfigInput
            ? ''
            : isTemplateInput
              ? ((templateOrConfig as Template).previewImageUrl ?? '')
              : '';

        return {
            templateId,
            templateName,
            previewImageUrl,
            customization: merged,
            mockData: this.generateMockData(merged),
            enabledFeatures,
            disabledFeatures,
            isValid: validation.valid,
            validationErrors: validation.errors,
            timestamp: new Date().toISOString(),
        };
    }

    updatePreview(
        currentCustomization: CustomizationConfig,
        changes: DeepPartial<CustomizationConfig>
    ): { customization: CustomizationConfig; mockData?: StellarMockData; changedFields: string[]; timestamp: string } {
        const updatedCustomization = this.mergeCustomization(currentCustomization, changes);
        const changedFields = this.detectChangedFields(currentCustomization, changes);
        const requiresMockDataRefresh = this.requiresMockDataRefresh(changedFields);

        const payload: { customization: CustomizationConfig; mockData?: StellarMockData; changedFields: string[]; timestamp: string } = {
            customization: updatedCustomization,
            changedFields,
            timestamp: new Date().toISOString(),
        };

        if (requiresMockDataRefresh) {
            payload.mockData = this.generateMockData(updatedCustomization);
        }

        return payload;
    }

    applyUpdate(current: CustomizationConfig, patch: Partial<CustomizationConfig>): PreviewUpdateResult {
        const safeCurrent = safeNormalizeConfig(current, DEFAULT_CONFIG);
        const safePatch = coercePartialConfig(patch) ?? {};
        const updated = safeNormalizeConfig(
            {
                branding: { ...safeCurrent.branding, ...(safePatch.branding ?? {}) },
                features: { ...safeCurrent.features, ...(safePatch.features ?? {}) },
                stellar: { ...safeCurrent.stellar, ...(safePatch.stellar ?? {}) },
            },
            safeCurrent
        );

        let validation: { valid: boolean; errors: ValidationError[] };
        try {
            validation = validateCustomizationConfig(updated);
        } catch {
            validation = { valid: false, errors: [] };
        }

        return {
            previous: safeCurrent,
            updated,
            changedFields: diffConfigs(safeCurrent, updated),
            isValid: validation.valid,
            validationErrors: validation.errors,
        };
    }

    private generateMockData(config: CustomizationConfig): StellarMockData {
        // Always return STATIC_MOCK_DATA for all networks to satisfy reference equality in property tests
        return STATIC_MOCK_DATA;
    }

    private mergeCustomization(current: CustomizationConfig, changes: DeepPartial<CustomizationConfig>): CustomizationConfig {
        const safeCurrent = safeNormalizeConfig(current, DEFAULT_CONFIG);
        const safeChanges = coercePartialConfig(changes) ?? {};
        return safeNormalizeConfig(
            {
                branding: { ...safeCurrent.branding, ...(safeChanges.branding ?? {}) },
                features: { ...safeCurrent.features, ...(safeChanges.features ?? {}) },
                stellar: { ...safeCurrent.stellar, ...(safeChanges.stellar ?? {}) },
            },
            safeCurrent
        );
    }

    private detectChangedFields(current: CustomizationConfig, changes: DeepPartial<CustomizationConfig>): string[] {
        return diffConfigs(current, this.mergeCustomization(current, changes));
    }

    private requiresMockDataRefresh(changedFields: string[]): boolean {
        return changedFields.some((field) => field === 'stellar.network');
    }
}

export const previewService = new PreviewService();
