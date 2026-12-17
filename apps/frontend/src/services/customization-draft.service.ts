import { createClient } from '@/lib/supabase/server';
import type { CustomizationConfig } from '@craft/types';

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const VALID_NETWORKS = ['mainnet', 'testnet', 'futurenet'] as const;
const FEATURE_KEYS = [
    'enableCharts',
    'enableTransactionHistory',
    'enableAnalytics',
    'enableNotifications',
] as const;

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

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function asString(value: unknown, fallback: string): string {
    return typeof value === 'string' ? value : fallback;
}

function asColor(value: unknown, fallback: string): string {
    return typeof value === 'string' && HEX_COLOR_RE.test(value.trim())
        ? value.trim().toLowerCase()
        : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

/**
 * Deep-merge persisted JSONB with defaults so partial/stale drafts are always
 * safe to hand to the UI without crashing on missing fields.
 *
 * The output is canonical: keys are emitted in a fixed order and values are
 * coerced/validated, so the UI can compare a live config against the persisted
 * snapshot to detect unsaved changes deterministically.
 */
export function normalizeDraftConfig(raw: unknown): CustomizationConfig {
    const src = asRecord(raw);
    const branding = asRecord(src.branding);
    const features = asRecord(src.features);
    const stellar = asRecord(src.stellar);

    const network = asString(stellar.network, DEFAULT_CONFIG.stellar.network);
    const validNetwork = (VALID_NETWORKS as readonly string[]).includes(network)
        ? (network as CustomizationConfig['stellar']['network'])
        : DEFAULT_CONFIG.stellar.network;

    const normalizedFeatures = {} as CustomizationConfig['features'];
    for (const key of FEATURE_KEYS) {
        (normalizedFeatures as Record<string, boolean>)[key] = asBoolean(
            features[key],
            DEFAULT_CONFIG.features[key]
        );
    }

    return {
        branding: {
            appName: asString(branding.appName, DEFAULT_CONFIG.branding.appName),
            primaryColor: asColor(
                branding.primaryColor,
                DEFAULT_CONFIG.branding.primaryColor
            ),
            secondaryColor: asColor(
                branding.secondaryColor,
                DEFAULT_CONFIG.branding.secondaryColor
            ),
            fontFamily: asString(
                branding.fontFamily,
                DEFAULT_CONFIG.branding.fontFamily
            ),
        },
        features: normalizedFeatures,
        stellar: {
            network: validNetwork,
            horizonUrl: asString(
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
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('Invalid customization config: expected an object');
    }

    const src = config as Record<string, unknown>;
    const branding = src.branding;
    const features = src.features;
    const stellar = src.stellar;

    if (!branding || typeof branding !== 'object' || Array.isArray(branding)) {
        throw new Error('Invalid customization config: missing branding');
    }
    if (!features || typeof features !== 'object' || Array.isArray(features)) {
        throw new Error('Invalid customization config: missing features');
    }
    if (!stellar || typeof stellar !== 'object' || Array.isArray(stellar)) {
        throw new Error('Invalid customization config: missing stellar');
    }

    const b = branding as Record<string, unknown>;
    if (typeof b.appName !== 'string') {
        throw new Error('Invalid customization config: branding.appName must be a string');
    }
    if (typeof b.primaryColor !== 'string' || !HEX_COLOR_RE.test(b.primaryColor.trim())) {
        throw new Error('Invalid customization config: branding.primaryColor must be a hex color');
    }
    if (typeof b.secondaryColor !== 'string' || !HEX_COLOR_RE.test(b.secondaryColor.trim())) {
        throw new Error('Invalid customization config: branding.secondaryColor must be a hex color');
    }
    if (typeof b.fontFamily !== 'string') {
        throw new Error('Invalid customization config: branding.fontFamily must be a string');
    }

    const f = features as Record<string, unknown>;
    for (const key of FEATURE_KEYS) {
        if (typeof f[key] !== 'boolean') {
            throw new Error(`Invalid customization config: features.${key} must be a boolean`);
        }
    }

    const s = stellar as Record<string, unknown>;
    if (
        typeof s.network !== 'string' ||
        !(VALID_NETWORKS as readonly string[]).includes(s.network)
    ) {
        throw new Error('Invalid customization config: stellar.network is not supported');
    }
    if (typeof s.horizonUrl !== 'string' || s.horizonUrl.trim().length === 0) {
        throw new Error('Invalid customization config: stellar.horizonUrl must be a non-empty string');
    }

    return normalizeDraftConfig(config);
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
            throw new Error(`Failed to save draft: ${error.message}`);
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
        if (error) throw new Error(`Failed to get draft: ${error.message}`);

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
        if (error) throw new Error(`Failed to load deployment: ${error.message}`);
        if (!deployment) return null;
        if (deployment.user_id !== userId) throw new Error('Forbidden');

        return this.getDraft(userId, deployment.template_id);
    }

    private mapRow(row: any): CustomizationDraft {
        return {
            id: row.id,
            userId: row.user_id,
            templateId: row.template_id,
            customizationConfig: normalizeDraftConfig(row.customization_config),
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at),
        };
    }
}

export const customizationDraftService = new CustomizationDraftService();
