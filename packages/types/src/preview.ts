import { CustomizationConfig } from './customization';
import { StellarMockData } from './stellar';

export type DeepPartial<T> = {
    [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};

/**
 * Identity metadata used to detect stale preview drafts and out-of-order responses.
 * All fields are optional to remain backward compatible with existing consumers.
 */
export interface PreviewRequestIdentity {
    /** Identifier of the draft being previewed. */
    draftId?: string;
    /** Monotonically increasing version of the draft, used to reject stale responses. */
    version?: number;
    /** Identifier of the individual preview request, used to correlate responses. */
    requestId?: string;
}

export interface PreviewPayload extends PreviewRequestIdentity {
    customization: CustomizationConfig;
    mockData: StellarMockData;
    timestamp: string;
}

export interface PreviewAsset {
    url: string;
    type: 'image' | 'font' | 'icon';
}

export interface PreviewData extends PreviewRequestIdentity {
    html: string;
    css: string;
    assets: PreviewAsset[];
    mockData: StellarMockData;
}
export interface PreviewUpdate {
    changes: DeepPartial<CustomizationConfig>;
    changedFields: string[];
    requiresMockDataRefresh: boolean;
}

export interface PreviewUpdatePayload extends PreviewRequestIdentity {
    customization: CustomizationConfig;
    mockData?: StellarMockData;
    changedFields: string[];
    timestamp: string;
}

export type PreviewStatus = 'loading' | 'ready' | 'error';

export type ViewportClass = 'mobile' | 'tablet' | 'desktop';

export const VIEWPORT_DIMENSIONS: Record<ViewportClass, { width: number; height: number }> = {
    mobile: { width: 375, height: 812 },
    tablet: { width: 768, height: 1024 },
    desktop: { width: 1440, height: 900 },
};