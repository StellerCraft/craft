import { createClient } from '@/lib/supabase/server';
import type {
    Template,
    TemplateFilters,
    TemplateMetadata,
    TemplateCategory,
} from '@craft/types';

const ALLOWED_REPOSITORY_PROTOCOLS = new Set(['https:', 'http:']);
const ALLOWED_IMAGE_PROTOCOLS = new Set(['https:', 'http:']);
const MAX_URL_LENGTH = 2048;

const VALID_CATEGORIES: readonly TemplateCategory[] = [
    'defi',
    'nft',
    'gaming',
    'social',
    'utility',
    'other',
];

const VALID_BLOCKCHAIN_TYPES = ['stellar', 'ethereum', 'polygon', 'solana'] as const;

const MAX_SEARCH_LENGTH = 200;
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 100;
const RETRYABLE_ERROR_CODES = new Set([
    'PGRST000',
    'PGRST001',
    'PGRST002',
    'PGRST003',
    '08000',
    '08003',
    '08006',
    '08001',
    '08004',
    '57P01',
    '57P02',
    '57P03',
    '53300',
    '57014',
]);

export type TemplateServiceErrorCode =
    | 'TEMPLATE_LIST_FAILED'
    | 'TEMPLATE_LIST_DENIED'
    | 'TEMPLATE_LIST_TIMEOUT'
    | 'TEMPLATE_LIST_INVALID_INPUT';

export class TemplateServiceError extends Error {
    readonly code: TemplateServiceErrorCode;
    readonly retryable: boolean;

    constructor(code: TemplateServiceErrorCode, message: string, retryable = false) {
        super(message);
        this.name = 'TemplateServiceError';
        this.code = code;
        this.retryable = retryable;
    }
}

interface NormalizedFilters {
    category?: TemplateCategory;
    blockchainType?: string;
    search?: string;
}

export class TemplateService {
    /**
     * List all templates with optional filtering
     */
    async listTemplates(filters?: TemplateFilters): Promise<Template[]> {
        const normalized = this.normalizeFilters(filters);

        let lastError: TemplateServiceError | undefined;

        for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt++) {
            try {
                return await this.executeListTemplates(normalized);
            } catch (err) {
                const mapped = this.mapListError(err);
                lastError = mapped;

                if (!mapped.retryable || attempt === MAX_RETRY_ATTEMPTS - 1) {
                    throw mapped;
                }

                await this.delay(RETRY_BASE_DELAY_MS * 2 ** attempt);
            }
        }

        throw lastError ?? new TemplateServiceError(
            'TEMPLATE_LIST_FAILED',
            'Failed to list templates'
        );
    }

    /**
     * Validate and normalize incoming filter values.
     * Unknown category/blockchainType values and empty strings are ignored
     * rather than forwarded to the query.
     */
    private normalizeFilters(filters?: TemplateFilters): NormalizedFilters {
        const normalized: NormalizedFilters = {};

        if (!filters || typeof filters !== 'object') {
            return normalized;
        }

        const rawCategory = typeof filters.category === 'string' ? filters.category.trim() : '';
        if (rawCategory) {
            const category = rawCategory.toLowerCase() as TemplateCategory;
            if (VALID_CATEGORIES.includes(category)) {
                normalized.category = category;
            }
        }

        const rawBlockchain =
            typeof filters.blockchainType === 'string' ? filters.blockchainType.trim() : '';
        if (rawBlockchain) {
            const blockchainType = rawBlockchain.toLowerCase();
            if ((VALID_BLOCKCHAIN_TYPES as readonly string[]).includes(blockchainType)) {
                normalized.blockchainType = blockchainType;
            }
        }

        const rawSearch =
            typeof filters.search === 'string'
                ? filters.search.trim()
                : typeof (filters as { q?: unknown }).q === 'string'
                  ? (filters as { q: string }).q.trim()
                  : '';

        if (rawSearch) {
            if (rawSearch.length > MAX_SEARCH_LENGTH) {
                throw new TemplateServiceError(
                    'TEMPLATE_LIST_INVALID_INPUT',
                    'Search query is too long'
                );
            }
            normalized.search = rawSearch;
        }

        return normalized;
    }

    /**
     * Escape a search term for use inside a PostgREST `or` filter expression.
     * Strips characters that could break out of the ilike pattern or the
     * surrounding `or(...)` expression.
     */
    private escapeSearchTerm(term: string): string {
        return term
            .replace(/[\\%_]/g, (match) => `\\${match}`)
            .replace(/[,()]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    private async executeListTemplates(filters: NormalizedFilters): Promise<Template[]> {
        const supabase = createClient();

        let query = supabase
            .from('templates')
            .select('*')
            .eq('is_active', true)
            .order('created_at', { ascending: false });

        // Apply category filter
        if (filters.category) {
            query = query.eq('category', filters.category);
        }

        // Apply blockchain type filter
        if (filters.blockchainType) {
            query = query.eq('blockchain_type', filters.blockchainType);
        }

        // Apply search filter
        if (filters.search) {
            const escaped = this.escapeSearchTerm(filters.search);
            if (escaped) {
                query = query.or(
                    `name.ilike.%${escaped}%,description.ilike.%${escaped}%`
                );
            }
        }

        const { data, error } = await query;

        if (error) {
            throw error;
        }

        if (!Array.isArray(data)) {
            return [];
        }

        return data
            .filter((row) => row && typeof row === 'object')
            .map((row) => this.mapDatabaseToTemplate(row));
    }

    /**
     * Map provider errors to typed, non-leaking errors.
     */
    private mapListError(err: unknown): TemplateServiceError {
        if (err instanceof TemplateServiceError) {
            return err;
        }

        const error = (err ?? {}) as {
            code?: string;
            message?: string;
            status?: number;
            name?: string;
        };

        const code = typeof error.code === 'string' ? error.code : '';
        const message = typeof error.message === 'string' ? error.message : '';
        const status = typeof error.status === 'number' ? error.status : undefined;

        const isTimeout =
            error.name === 'AbortError' ||
            code === '57014' ||
            /timeout|timed out|aborted/i.test(message);

        if (isTimeout) {
            return new TemplateServiceError(
                'TEMPLATE_LIST_TIMEOUT',
                'Template catalog request timed out',
                true
            );
        }

        const isDenied =
            status === 401 ||
            status === 403 ||
            code === '42501' ||
            /permission denied|unauthorized|forbidden|row-level security/i.test(message);

        if (isDenied) {
            return new TemplateServiceError(
                'TEMPLATE_LIST_DENIED',
                'Access to the template catalog was denied'
            );
        }

        const isRetryable =
            RETRYABLE_ERROR_CODES.has(code) ||
            (status !== undefined && status >= 500) ||
            /network|fetch failed|econnreset|etimedout/i.test(message);

        return new TemplateServiceError(
            'TEMPLATE_LIST_FAILED',
            'Failed to list templates',
            isRetryable
        );
    }

    private delay(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * Get a single template by ID
     */
    async getTemplate(templateId: string): Promise<Template> {
        const supabase = createClient();

        const { data, error } = await supabase
            .from('templates')
            .select('*')
            .eq('id', templateId)
            .eq('is_active', true)
            .single();

        if (error) {
            throw new Error('Failed to get template');
        }

        if (!data) {
            throw new Error('Template not found');
        }

        return this.mapDatabaseToTemplate(data);
    }

    /**
     * Get template metadata including usage statistics
     */
    async getTemplateMetadata(templateId: string): Promise<TemplateMetadata> {
        const supabase = createClient();

        // Get template
        const { data: template, error: templateError } = await supabase
            .from('templates')
            .select('id, name, created_at, updated_at')
            .eq('id', templateId)
            .single();

        if (templateError || !template) {
            throw new Error('Template not found');
        }

        // Get deployment count
        const { count } = await supabase
            .from('deployments')
            .select('*', { count: 'exact', head: true })
            .eq('template_id', templateId);

        return {
            id: template.id,
            name: template.name,
            version: '1.0.0', // TODO: Add versioning
            lastUpdated: new Date(template.updated_at),
            totalDeployments: count || 0,
        };
    }

    /**
     * Normalize and validate a canonical URL.
     * Rejects empty, malformed, oversized, and unsafe-scheme values.
     */
    normalizeCanonicalUrl(
        value: unknown,
        options: { allowedProtocols: Set<string>; required: boolean }
    ): string {
        if (value === null || value === undefined) {
            if (options.required) {
                throw new Error('Invalid canonical URL');
            }
            return '';
        }

        if (typeof value !== 'string') {
            throw new Error('Invalid canonical URL');
        }

        const trimmed = value.trim();
        if (!trimmed) {
            if (options.required) {
                throw new Error('Invalid canonical URL');
            }
            return '';
        }

        if (trimmed.length > MAX_URL_LENGTH) {
            throw new Error('Invalid canonical URL');
        }

        let parsed: URL;
        try {
            parsed = new URL(trimmed);
        } catch {
            throw new Error('Invalid canonical URL');
        }

        if (!options.allowedProtocols.has(parsed.protocol)) {
            throw new Error('Invalid canonical URL');
        }

        if (!parsed.hostname) {
            throw new Error('Invalid canonical URL');
        }

        // Drop credentials and fragments; keep a deterministic canonical form.
        parsed.username = '';
        parsed.password = '';
        parsed.hash = '';

        return parsed.toString();
    }

    /**
     * Map database row to Template type
     */
    private mapDatabaseToTemplate(data: any): Template {
        const schema = data.customization_schema;

        const baseRepositoryUrl = this.normalizeCanonicalUrl(
            data.base_repository_url,
            { allowedProtocols: ALLOWED_REPOSITORY_PROTOCOLS, required: true }
        );

        const previewImageUrl = this.normalizeCanonicalUrl(
            data.preview_image_url,
            { allowedProtocols: ALLOWED_IMAGE_PROTOCOLS, required: false }
        );

        return {
            id: data.id,
            name: data.name,
            description: data.description || '',
            category: data.category as TemplateCategory,
            blockchainType: 'stellar',
            baseRepositoryUrl,
            previewImageUrl,
            features: this.extractFeatures(schema),
            customizationSchema: schema,
            isActive: data.is_active,
            createdAt: new Date(data.created_at),
        };
    }

    /**
     * Extract features from customization schema
     */
    private extractFeatures(schema: any): Array<{
        id: string;
        name: string;
        description: string;
        enabled: boolean;
        configurable: boolean;
    }> {
        const features: any[] = [];

        if (schema.features) {
            Object.entries(schema.features).forEach(([key, value]: [string, any]) => {
                features.push({
                    id: key,
                    name: this.formatFeatureName(key),
                    description: `Enable ${this.formatFeatureName(key).toLowerCase()}`,
                    enabled: value.default || false,
                    configurable: true,
                });
            });
        }

        return features;
    }

    /**
     * Format feature key to readable name
     */
    private formatFeatureName(key: string): string {
        return key
            .replace(/^enable/, '')
            .replace(/([A-Z])/g, ' $1')
            .trim();
    }
}

// Export singleton instance
export const templateService = new TemplateService();
