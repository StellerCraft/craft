import type { StellarNetwork } from './stellar';

export type TemplateCategory = 'dex' | 'lending' | 'payment' | 'asset-issuance';

/** All allowed template categories — use for validation and documentation. */
export const TEMPLATE_CATEGORIES: readonly TemplateCategory[] = [
    'dex',
    'lending',
    'payment',
    'asset-issuance',
] as const;

/** All allowed blockchain types — use for validation and documentation. */
export const BLOCKCHAIN_TYPES: readonly ['stellar'][] = ['stellar'] as const;

export interface Template {
    id: string;
    name: string;
    description: string;
    category: TemplateCategory;
    blockchainType: 'stellar';
    baseRepositoryUrl: string;
    previewImageUrl: string;
    /**
     * Optional canonical URL for the template (e.g. its public documentation or
     * landing page). Consumers should treat this as a normalized absolute URL:
     * trimmed, lowercased scheme/host, no trailing slash, and no query or
     * fragment. Values that cannot be normalized to an absolute http(s) URL
     * should be omitted rather than stored as-is.
     */
    canonicalUrl?: string;
    /** Keyword tags used for full-text search and discovery. */
    tags: string[];
    features: TemplateFeature[];
    customizationSchema: CustomizationSchema;
    isActive: boolean;
    createdAt: Date;
    /** ts_rank relevance score — present when returned from searchTemplates(). */
    relevanceScore?: number;
}

export interface TemplateFeature {
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    configurable: boolean;
}

export interface CustomizationSchema {
    branding: BrandingOptions;
    features: FeatureToggles;
    stellar: StellarConfiguration;
}

export interface BrandingOptions {
    appName: { type: 'string'; required: boolean };
    logoUrl?: { type: 'string'; required: boolean };
    primaryColor: { type: 'color'; required: boolean };
    secondaryColor: { type: 'color'; required: boolean };
    fontFamily: { type: 'string'; required: boolean };
}

export interface FeatureToggles {
    enableCharts: { type: 'boolean'; default: boolean };
    enableTransactionHistory: { type: 'boolean'; default: boolean };
    enableAnalytics: { type: 'boolean'; default: boolean };
    enableNotifications: { type: 'boolean'; default: boolean };
}

export interface StellarConfiguration {
    network: { type: 'enum'; values: StellarNetwork[]; required: true };
    horizonUrl: { type: 'string'; required: true };
    sorobanRpcUrl: { type: 'string'; required: false };
    assetPairs: { type: 'array'; required: false };
}

export interface TemplateFilters {
    category?: TemplateCategory;
    /** Legacy ilike search — kept for backward compatibility. */
    search?: string;
    blockchainType?: 'stellar';
    /** Full-text search query (phrase / prefix / keyword). Takes precedence over `search`. */
    q?: string;
}

export interface TemplateMetadata {
    id: string;
    name: string;
    version: string;
    lastUpdated: Date;
    totalDeployments: number;
}

/** Machine-readable error codes for template catalog filtering failures. */
export type TemplateCatalogErrorCode =
    | 'invalid_filter'
    | 'unauthorized'
    | 'forbidden'
    | 'timeout'
    | 'network'
    | 'rate_limited'
    | 'server_error'
    | 'unknown';

/** Error codes that indicate a transient failure and may be retried. */
export const RETRYABLE_TEMPLATE_CATALOG_ERROR_CODES: readonly TemplateCatalogErrorCode[] = [
    'timeout',
    'network',
    'rate_limited',
    'server_error',
] as const;

/** Error codes that indicate access was denied (do not retry). */
export const DENIED_TEMPLATE_CATALOG_ERROR_CODES: readonly TemplateCatalogErrorCode[] = [
    'unauthorized',
    'forbidden',
] as const;

/** Discriminated error type for template catalog filtering operations. */
export interface TemplateCatalogError {
    code: TemplateCatalogErrorCode;
    message: string;
    /** Whether the operation may be retried. */
    retryable: boolean;
    /** HTTP status code, when the error originated from a response. */
    status?: number;
    /** Suggested delay in milliseconds before retrying, when applicable. */
    retryAfterMs?: number;
    /** Underlying cause, kept for diagnostics (never contains secrets/PII). */
    cause?: unknown;
}

/** Normalized, validated filter shape used by the template catalog service. */
export interface NormalizedTemplateFilters {
    category?: TemplateCategory;
    blockchainType?: 'stellar';
    /** Trimmed, non-empty full-text query (takes precedence over legacy search). */
    q?: string;
    /** Trimmed, non-empty legacy search term. */
    search?: string;
}

/** Result of validating raw template filters. */
export type TemplateFilterValidationResult =
    | { ok: true; filters: NormalizedTemplateFilters }
    | { ok: false; error: TemplateCatalogError };

/** Type guard for TemplateCatalogError. */
export function isTemplateCatalogError(value: unknown): value is TemplateCatalogError {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const candidate = value as Partial<TemplateCatalogError>;
    return (
        typeof candidate.code === 'string' &&
        typeof candidate.message === 'string' &&
        typeof candidate.retryable === 'boolean'
    );
}

/** Returns true when the given error code is retryable. */
export function isRetryableTemplateCatalogErrorCode(code: TemplateCatalogErrorCode): boolean {
    return RETRYABLE_TEMPLATE_CATALOG_ERROR_CODES.includes(code);
}

/** Returns true when the given error code represents denied access. */
export function isDeniedTemplateCatalogErrorCode(code: TemplateCatalogErrorCode): boolean {
    return DENIED_TEMPLATE_CATALOG_ERROR_CODES.includes(code);
}
