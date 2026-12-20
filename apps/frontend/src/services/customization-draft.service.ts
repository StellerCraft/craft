import { createClient } from '@/lib/supabase/server';
import type { CustomizationConfig } from '@craft/types';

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

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const STELLAR_NETWORKS = new Set(['testnet', 'mainnet', 'futurenet']);
const FEATURE_KEYS = [
    'enableCharts',
    'enableTransactionHistory',
    'enableAnalytics',
    'enableNotifications',
] as const;

function isPlainObject(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function pickString(value: unknown, fallback: string): string {
    return typeof value === 'string' ? value : fallback;
}

function pickColor(value: unknown, fallback: string): string {
    return typeof value === 'string' && HEX_COLOR_RE.test(value.trim())
        ? value.trim()
        : fallback;
}

function pickBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

/**
 * Deep-merge persisted JSONB with defaults so partial/stale drafts are always
 * safe to hand to the UI without crashing on missing fields.
 *
 * Malformed values (non-objects, wrong primitive types, invalid colors or
 * unknown networks) are discarded in favour of the defaults so a stale or
 * corrupted draft can never poison the preview.
 */
export function normalizeDraftConfig(raw: unknown): CustomizationConfig {
    let parsed: unknown = raw;

    // Persisted JSONB may arrive as a JSON string (e.g. legacy rows).
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            parsed = null;
        }
    }

    const src = isPlainObject(parsed) ? parsed : {};
    const branding = isPlainObject(src.branding) ? src.branding : {};
    const features = isPlainObject(src.features) ? src.features : {};
    const stellar = isPlainObject(src.stellar) ? src.stellar : {};

    const network = pickString(stellar.network, DEFAULT_CONFIG.stellar.network);

    return {
        branding: {
            appName: pickString(branding.appName, DEFAULT_CONFIG.branding.appName),
            primaryColor: pickColor(
                branding.primaryColor,
                DEFAULT_CONFIG.branding.primaryColor
            ),
            secondaryColor: pickColor(
                branding.secondaryColor,
                DEFAULT_CONFIG.branding.secondaryColor
            ),
            fontFamily: pickString(
                branding.fontFamily,
                DEFAULT_CONFIG.branding.fontFamily
            ),
        },
        features: {
            enableCharts: pickBoolean(
                features.enableCharts,
                DEFAULT_CONFIG.features.enableCharts
            ),
            enableTransactionHistory: pickBoolean(
                features.enableTransactionHistory,
                DEFAULT_CONFIG.features.enableTransactionHistory
            ),
            enableAnalytics: pickBoolean(
                features.enableAnalytics,
                DEFAULT_CONFIG.features.enableAnalytics
            ),
            enableNotifications: pickBoolean(
                features.enableNotifications,
                DEFAULT_CONFIG.features.enableNotifications
            ),
        },
        stellar: {
            network: STELLAR_NETWORKS.has(network)
                ? network
                : DEFAULT_CONFIG.stellar.network,
            horizonUrl: pickString(
                stellar.horizonUrl,
                DEFAULT_CONFIG.stellar.horizonUrl
            ),
        },
    };
}

/**
 * Validate a config shape before persisting. Throws on malformed input so
 * callers get a deterministic error instead of writing corrupt JSONB.
 */
export function validateDraftConfig(config: unknown): CustomizationConfig {
    if (!isPlainObject(config)) {
        throw new Error('Invalid customization config: expected an object');
    }

    const { branding, features, stellar } = config;

    if (!isPlainObject(branding)) {
        throw new Error('Invalid customization config: missing branding');
    }
    if (!isPlainObject(features)) {
        throw new Error('Invalid customization config: missing features');
    }
    if (!isPlainObject(stellar)) {
        throw new Error('Invalid customization config: missing stellar');
    }

    if (typeof branding.appName !== 'string') {
        throw new Error('Invalid customization config: branding.appName must be a string');
    }
    if (
        typeof branding.primaryColor !== 'string' ||
        !HEX_COLOR_RE.test(branding.primaryColor.trim())
    ) {
        throw new Error('Invalid customization config: branding.primaryColor must be a hex color');
    }
    if (
        typeof branding.secondaryColor !== 'string' ||
        !HEX_COLOR_RE.test(branding.secondaryColor.trim())
    ) {
        throw new Error('Invalid customization config: branding.secondaryColor must be a hex color');
    }
    if (typeof branding.fontFamily !== 'string') {
        throw new Error('Invalid customization config: branding.fontFamily must be a string');
    }

    for (const key of FEATURE_KEYS) {
        if (typeof features[key] !== 'boolean') {
            throw new Error(`Invalid customization config: features.${key} must be a boolean`);
        }
    }

    if (typeof stellar.network !== 'string' || !STELLAR_NETWORKS.has(stellar.network)) {
        throw new Error('Invalid customization config: stellar.network is not supported');
    }
    if (typeof stellar.horizonUrl !== 'string' || stellar.horizonUrl.trim().length === 0) {
        throw new Error('Invalid customization config: stellar.horizonUrl must be a non-empty string');
    }

    return normalizeDraftConfig(config);
}

/**
 * Map a Supabase/PostgREST error to a safe, user-facing message without
 * leaking internal provider payloads or credentials.
 */
function toSafeError(error: any, fallback: string): Error {
    const code: string | undefined = error?.code;
    const status: number | undefined = error?.status;

    if (code === '42501' || status === 401 || status === 403) {
        return new Error('Forbidden');
    }
    if (code === '57014' || status === 408 || status === 504) {
        return new Error('Request timed out. Please try again.');
    }
    if (code === 'PGRST301' || status === 429 || status === 503) {
        return new Error('Service temporarily unavailable. Please try again.');
    }
    return new Error(fallback);
}

export interface CustomizationDraft {
    id: string;
    userId: string;
    templateId: string;
    customizationConfig: CustomizationConfig;
    createdAt: Date;
    updatedAt: Date;
}

export class CustomizationDraftService {
    /**
     * Save (create or overwrite) a customization draft for a user+template pair.
     * Only one draft per user per template is kept.
     */
    async saveDraft(
        userId: string,
        templateId: string,
        config: CustomizationConfig
    ): Promise<CustomizationDraft> {
        const normalizedConfig = validateDraftConfig(config);
        const supabase = createClient();

        // Verify the template exists and is active
        const { data: template, error: templateError } = await supabase
            .from('templates')
            .select('id')
            .eq('id', templateId)
            .eq('is_active', true)
            .single();

        if (templateError || !template) {
            throw new Error('Template not found');
        }

        const { data, error } = await supabase
            .from('customization_drafts')
            .upsert(
                {
                    user_id: userId,
                    template_id: templateId,
                    customization_config: normalizedConfig as any,
                    updated_at: new Date().toISOString(),
                },
                { onConflict: 'user_id,template_id' }
            )
            .select()
            .single();

        if (error) {
            throw toSafeError(error, 'Failed to save draft');
        }
        if (!data) {
            throw new Error('Failed to save draft');
        }

        return this.mapRow(data);
    }

    /**
     * Get the saved draft for a user+template pair, or null if none exists.
     */
    async getDraft(
        userId: string,
        templateId: string
    ): Promise<CustomizationDraft | null> {
        const supabase = createClient();

        const { data, error } = await supabase
            .from('customization_drafts')
            .select('*')
            .eq('user_id', userId)
            .eq('template_id', templateId)
            .single();

        if (error?.code === 'PGRST116') return null; // no rows
        if (error) throw toSafeError(error, 'Failed to get draft');

        return data ? this.mapRow(data) : null;
    }

    /**
     * Load a draft via deployment context — resolves the template from the
     * deployment, then delegates to getDraft. Returns null if no draft exists.
     */
    async getDraftByDeployment(
        userId: string,
        deploymentId: string
    ): Promise<CustomizationDraft | null> {
        const supabase = createClient();

        const { data: deployment, error } = await supabase
            .from('deployments')
            .select('template_id, user_id')
            .eq('id', deploymentId)
            .single();

        if (error?.code === 'PGRST116') return null;
        if (error) throw toSafeError(error, 'Failed to load deployment');
        if (!deployment) return null;
        if (deployment.user_id !== userId) throw new Error('Forbidden');

        return this.getDraft(userId, deployment.template_id);
    }

    private mapRow(row: any): CustomizationDraft {
        const createdAt = new Date(row?.created_at);
        const updatedAt = new Date(row?.updated_at);
        const now = new Date();

        return {
            id: row.id,
            userId: row.user_id,
            templateId: row.template_id,
            customizationConfig: normalizeDraftConfig(row.customization_config),
            createdAt: Number.isNaN(createdAt.getTime()) ? now : createdAt,
            updatedAt: Number.isNaN(updatedAt.getTime()) ? now : updatedAt,
        };
    }
}

export const customizationDraftService = new CustomizationDraftService();
