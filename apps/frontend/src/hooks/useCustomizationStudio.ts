'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import type { CustomizationConfig } from '@craft/types';

/**
 * Save lifecycle for a customization draft.
 *
 * State transitions:
 * - idle -> saving: a change begins a save attempt.
 * - saving -> saved: the POST resolves successfully and the current draft becomes the saved snapshot.
 * - saving -> error: the POST fails or the request is rejected.
 * - saved -> idle: the success indicator is cleared after a short delay.
 * - error -> idle: a later edit or retry clears the error state.
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Public contract for the customization studio hook.
 *
 * The hook exposes the current draft, a dirty-check against the last saved
 * snapshot, the save-state machine, and the imperative setters used by the
 * editor UI. `setConfig` updates the draft and schedules the debounced autosave;
 * `save` persists the latest draft immediately and resets the saved snapshot on
 * success.
 */
export interface UseCustomizationStudioReturn {
  config: CustomizationConfig;
  isDirty: boolean;
  saveState: SaveState;
  saveError: string | null;
  loadError: string | null;
  loading: boolean;
  networkSwitchError: string | null;
  isSwitchingNetwork: boolean;
  setConfig: (config: CustomizationConfig) => void;
  save: (next?: CustomizationConfig) => Promise<void>;
  switchNetwork: (network: string) => Promise<boolean>;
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

const AUTO_SAVE_DELAY_MS = 2000;
const SAVED_INDICATOR_DELAY_MS = 2000;
const REQUEST_TIMEOUT_MS = 15000;

const VALID_NETWORKS = ['testnet', 'mainnet', 'futurenet'] as const;
type StellarNetwork = (typeof VALID_NETWORKS)[number];

const NETWORK_HORIZON_URLS: Record<StellarNetwork, string> = {
  testnet: 'https://horizon-testnet.stellar.org',
  mainnet: 'https://horizon.stellar.org',
  futurenet: 'https://horizon-futurenet.stellar.org',
};

function isValidNetwork(value: unknown): value is StellarNetwork {
  return typeof value === 'string' && (VALID_NETWORKS as readonly string[]).includes(value);
}

/**
 * Deterministic deep equality for customization configs.
 *
 * Avoids JSON.stringify key-ordering pitfalls and treats undefined/absent
 * optional fields consistently. Only plain JSON-like values are expected.
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
  const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    if (!deepEqual(aObj[key], bObj[key])) return false;
  }
  return true;
}

/**
 * Sanitized error message for save failures. Never leaks provider payloads.
 */
function sanitizeSaveError(status?: number): string {
  if (status === 401 || status === 403) return 'You do not have permission to save this draft.';
  if (status === 408 || status === 504) return 'Save timed out. Please retry.';
  if (status && status >= 500) return 'Server error while saving. Please retry.';
  if (status) return `Save failed (${status}).`;
  return 'Network error while saving. Please retry.';
}

/**
 * Normalizes an untrusted draft payload into a complete CustomizationConfig.
 *
 * Malformed, empty, or partially-populated payloads fall back to the defaults
 * field-by-field so the editor never renders with missing sections. Unknown
 * fields are dropped and non-string/non-boolean values are ignored.
 */
function normalizeConfig(input: unknown): CustomizationConfig {
  if (!input || typeof input !== 'object') return DEFAULT_CONFIG;
  const raw = input as Record<string, unknown>;
  const branding = (raw.branding && typeof raw.branding === 'object'
    ? (raw.branding as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const features = (raw.features && typeof raw.features === 'object'
    ? (raw.features as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const stellar = (raw.stellar && typeof raw.stellar === 'object'
    ? (raw.stellar as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  const str = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.length > 0 ? value : fallback;
  const bool = (value: unknown, fallback: boolean): boolean =>
    typeof value === 'boolean' ? value : fallback;

  return {
    branding: {
      appName: typeof branding.appName === 'string' ? branding.appName : DEFAULT_CONFIG.branding.appName,
      primaryColor: str(branding.primaryColor, DEFAULT_CONFIG.branding.primaryColor),
      secondaryColor: str(branding.secondaryColor, DEFAULT_CONFIG.branding.secondaryColor),
      fontFamily: str(branding.fontFamily, DEFAULT_CONFIG.branding.fontFamily),
    },
    features: {
      enableCharts: bool(features.enableCharts, DEFAULT_CONFIG.features.enableCharts),
      enableTransactionHistory: bool(
        features.enableTransactionHistory,
        DEFAULT_CONFIG.features.enableTransactionHistory,
      ),
      enableAnalytics: bool(features.enableAnalytics, DEFAULT_CONFIG.features.enableAnalytics),
      enableNotifications: bool(features.enableNotifications, DEFAULT_CONFIG.features.enableNotifications),
    },
    stellar: {
      network: stellar.network === 'mainnet' ? 'mainnet' : DEFAULT_CONFIG.stellar.network,
      horizonUrl: str(stellar.horizonUrl, DEFAULT_CONFIG.stellar.horizonUrl),
    },
  };
}

/**
 * Maps an HTTP failure status to a safe, user-facing message.
 *
 * Never echoes response bodies or internal provider payloads so secrets and
 * PII cannot leak into the UI or logs.
 */
function describeHttpError(status: number, action: 'load' | 'save'): string {
  if (status === 401 || status === 403) {
    return action === 'load'
      ? 'You do not have permission to view this draft.'
      : 'You do not have permission to save this draft.';
  }
  if (status === 404) return 'Draft not found.';
  if (status === 408 || status === 504) return 'The request timed out. Please try again.';
  if (status >= 500) return 'The server is temporarily unavailable. Please try again.';
  return action === 'load' ? 'Failed to load draft.' : 'Failed to save draft.';
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Manages the customization draft lifecycle from load to save.
 *
 * The hook loads a draft on mount, tracks the current config versus the last
 * saved snapshot, and then follows the normal editor flow: load -> edit ->
 * debounce -> auto-save -> reset to idle after a short success window. Manual
 * saves reuse the same API contract as the debounced autosave, while the
 * debounced path intentionally serializes the latest draft snapshot so the save
 * reflects the user's most recent edit rather than an older closure.
 *
 * Concurrency: every load and save is tagged with the templateId it was issued
 * for plus a monotonically increasing request version. Responses that arrive
 * after the templateId changed, after unmount, or after a newer request was
 * issued are discarded so stale drafts can never overwrite newer state.
 */
export function useCustomizationStudio(templateId: string): UseCustomizationStudioReturn {
  const [config, setConfigState] = useState<CustomizationConfig>(DEFAULT_CONFIG);
  const [savedSnapshot, setSavedSnapshot] = useState<CustomizationConfig>(DEFAULT_CONFIG);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [networkSwitchError, setNetworkSwitchError] = useState<string | null>(null);
  const [isSwitchingNetwork, setIsSwitchingNetwork] = useState(false);

  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedIndicatorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMounted = useRef(true);
  const templateIdRef = useRef(templateId);
  const requestVersion = useRef(0);
  const activeLoadVersion = useRef(0);
  const activeSaveVersion = useRef(0);
  const loadAbort = useRef<AbortController | null>(null);
  const configRef = useRef<CustomizationConfig>(DEFAULT_CONFIG);
  const savedSnapshotRef = useRef<CustomizationConfig>(DEFAULT_CONFIG);
  const networkSwitchRequestId = useRef(0);
  const isSwitchingNetworkRef = useRef(false);

  templateIdRef.current = templateId;

  // Cancels a pending "saved -> idle" reset so it cannot overwrite a newer status.
  const cancelStatusReset = useCallback(() => {
    if (statusResetTimer.current) {
      clearTimeout(statusResetTimer.current);
      statusResetTimer.current = null;
    }
  }, []);

  // Shows "saved" for 2 s, replacing any reset still pending from an earlier save.
  const markSaved = useCallback(() => {
    cancelStatusReset();
    setSaveState('saved');
    statusResetTimer.current = setTimeout(() => {
      statusResetTimer.current = null;
      if (isMounted.current) setSaveState('idle');
    }, SAVED_INDICATOR_DELAY_MS);
  }, [cancelStatusReset]);

  // Load draft on mount / when templateId changes
  useEffect(() => {
    isMounted.current = true;
    let cancelled = false;
    const loadTemplateId = templateId;
    const version = ++requestVersion.current;
    activeLoadVersion.current = version;

    // Cancel any in-flight load for a previous templateId
    if (loadAbort.current) {
      loadAbort.current.abort();
      loadAbort.current = null;
    }
    const controller = new AbortController();
    loadAbort.current = controller;

    // Any pending autosave belongs to the previous templateId
    if (autoSaveTimer.current) {
      clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = null;
    }
    clearSavedIndicator();

    const isCurrent = () =>
      !cancelled &&
      isMounted.current &&
      templateIdRef.current === loadTemplateId &&
      activeLoadVersion.current === version;

    async function loadDraft() {
      setLoading(true);
      setLoadError(null);
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(`/api/drafts/${loadTemplateId}`, {
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (res.status === 404) {
          // No draft yet — fall back to normalized defaults
          configRef.current = DEFAULT_CONFIG;
          savedSnapshotRef.current = DEFAULT_CONFIG;
          setConfigState(DEFAULT_CONFIG);
          setSavedSnapshot(DEFAULT_CONFIG);
          return;
        }
        if (!res.ok) {
          setLoadError(describeHttpError(res.status, 'load'));
          return;
        }
        let payload: unknown = null;
        try {
          payload = await res.json();
        } catch {
          payload = null;
        }
        if (!isCurrent()) return;
        const rawConfig =
          payload && typeof payload === 'object' && 'customizationConfig' in payload
            ? (payload as { customizationConfig?: unknown }).customizationConfig
            : payload;
        const cfg = normalizeConfig(rawConfig);
        configRef.current = cfg;
        savedSnapshotRef.current = cfg;
        setConfigState(cfg);
        setSavedSnapshot(cfg);
      } catch (err) {
        if (!isCurrent()) return;
        if (isAbortError(err)) {
          setLoadError('The request timed out. Please try again.');
        } else {
          setLoadError('Failed to load draft.');
        }
      } finally {
        clearTimeout(timeoutId);
        if (loadAbort.current === controller) loadAbort.current = null;
        if (isCurrent()) setLoading(false);
      }
    }

    loadDraft();
    return () => {
      cancelled = true;
      controller.abort();
      if (loadAbort.current === controller) loadAbort.current = null;
      isMounted.current = false;
      if (autoSaveTimer.current) {
        clearTimeout(autoSaveTimer.current);
        autoSaveTimer.current = null;
      }
      cancelStatusReset();
      clearSavedIndicator();
    };
  }, [templateId, cancelStatusReset, clearSavedIndicator]);

  const isDirty = !deepEqual(config, savedSnapshot);

  /**
   * Persists a draft snapshot to the server and applies the result only if the
   * request is still the newest save for the current templateId.
   */
  const persistDraft = useCallback(
    async (configToSave: CustomizationConfig, saveTemplateId: string) => {
      const version = ++requestVersion.current;
      activeSaveVersion.current = version;
      clearSavedIndicator();
      setSaveState('saving');
      setSaveError(null);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      const isCurrent = () =>
        isMounted.current &&
        templateIdRef.current === saveTemplateId &&
        activeSaveVersion.current === version;

      try {
        const res = await fetch(`/api/drafts/${saveTemplateId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(configToSave),
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (!res.ok) {
          setSaveState('error');
          setSaveError(sanitizeSaveError(res.status));
          return;
        }
        savedSnapshotRef.current = configToSave;
        setSavedSnapshot(configToSave);
        setSaveState('saved');
        setSaveError(null);
        scheduleSavedIndicatorReset();
      } catch (err) {
        if (!isCurrent()) return;
        setSaveState('error');
        setSaveError(isAbortError(err) ? sanitizeSaveError(408) : sanitizeSaveError());
      } finally {
        clearTimeout(timeoutId);
      }
    },
    [config, templateId, cancelStatusReset, markSaved, clearSavedIndicator, scheduleSavedIndicatorReset],
  );

  /**
   * Persists the hook's current draft to the server.
   *
   * Call this from the explicit save action (for example, the toolbar button).
   * It always saves the latest value in the hook's render closure, cancels any
   * pending debounce timer, and then updates the saved snapshot on success.
   * Pending auto-save work is cleared here so a manual save does not race with a
   * still-scheduled debounced request.
   */
  const save = useCallback(
    async (next?: CustomizationConfig) => {
      const configToSave = next ?? configRef.current;
      if (autoSaveTimer.current) {
        clearTimeout(autoSaveTimer.current);
        autoSaveTimer.current = null;
      }
      await persistDraft(configToSave, templateId);
    },
    [templateId, persistDraft],
  );

  /**
   * Updates the draft configuration and schedules an auto-save debounce.
   *
   * Each call resets the pending timer; if a new config arrives before the prior
   * debounce fires, the earlier timer is cancelled and only the newest draft is
   * posted. The delay is controlled by AUTO_SAVE_DELAY_MS and the timer is
   * cancelled on unmount via the isMounted guard and teardown cleanup.
   *
   * The debounced request intentionally posts the `next` snapshot directly rather
   * than calling save() because the timer fires after the render that queued it,
   * and `save()` would otherwise capture the stale closure state from the earlier
   * render. The inline POST mirrors the same POST semantics as `save()` but uses
   * the config snapshot that was current when the debounce fired.
   */
  const setConfig = useCallback(
    (next: CustomizationConfig) => {
      configRef.current = next;
      setConfigState(next);
      cancelStatusReset();
      setSaveState('idle');
      setSaveError(null);
      clearSavedIndicator();

      const saveTemplateId = templateId;

      // Debounced auto-save
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = setTimeout(() => {
        autoSaveTimer.current = null;
        if (!isMounted.current || templateIdRef.current !== saveTemplateId) return;
        void persistDraft(next, saveTemplateId);
      }, AUTO_SAVE_DELAY_MS);
    },
    [templateId, persistDraft, clearSavedIndicator],
  );

  /**
   * Atomically switches the Stellar network.
   *
   * Validates the target network before any optimistic update, then persists
   * the change. On malformed input, denied access, timeout, or any other
   * failure, the previous network is restored and a sanitized error is surfaced.
   * Returns true when the switch was persisted, false otherwise.
   */
  const switchNetwork = useCallback(
    async (network: string): Promise<boolean> => {
      if (isSwitchingNetworkRef.current) return false;

      if (!isValidNetwork(network)) {
        setNetworkSwitchError('Invalid network selection.');
        return false;
      }

      const previousConfig = configRef.current;
      const previousNetwork = previousConfig.stellar?.network;
      if (previousNetwork === network) {
        setNetworkSwitchError(null);
        return true;
      }

      const optimisticConfig: CustomizationConfig = {
        ...previousConfig,
        stellar: {
          ...previousConfig.stellar,
          network,
          horizonUrl: NETWORK_HORIZON_URLS[network],
        },
      };

      isSwitchingNetworkRef.current = true;
      setIsSwitchingNetwork(true);
      setNetworkSwitchError(null);
      const requestId = ++networkSwitchRequestId.current;

      // Optimistic update only after validation succeeded.
      configRef.current = optimisticConfig;
      setConfigState(optimisticConfig);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const res = await fetch(`/api/drafts/${templateId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(optimisticConfig),
          signal: controller.signal,
        });
        if (!res.ok) {
          const err = new Error(sanitizeSaveError(res.status)) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        if (isMounted.current && requestId === networkSwitchRequestId.current) {
          savedSnapshotRef.current = optimisticConfig;
          setSavedSnapshot(optimisticConfig);
          setSaveState('saved');
          setSaveError(null);
          scheduleSavedIndicatorReset();
        }
        return true;
      } catch (err: any) {
        if (isMounted.current && requestId === networkSwitchRequestId.current) {
          // Roll back to the previous network on any failure.
          configRef.current = previousConfig;
          setConfigState(previousConfig);
          setNetworkSwitchError(
            isAbortError(err) ? sanitizeSaveError(408) : sanitizeSaveError(err?.status),
          );
        }
        return false;
      } finally {
        clearTimeout(timeoutId);
        if (requestId === networkSwitchRequestId.current) {
          isSwitchingNetworkRef.current = false;
          if (isMounted.current) setIsSwitchingNetwork(false);
        }
      }
    },
    [templateId, scheduleSavedIndicatorReset],
  );

  return {
    config,
    isDirty,
    saveState,
    saveError,
    loadError,
    loading,
    networkSwitchError,
    isSwitchingNetwork,
    setConfig,
    save,
    switchNetwork,
  };
}
