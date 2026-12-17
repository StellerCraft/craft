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
=======

/**
 * Manages the customization draft lifecycle from load to save.
 *
 * The hook loads a draft on mount, tracks the current config versus the last
 * saved snapshot, and then follows the normal editor flow: load -> edit ->
 * debounce -> auto-save -> reset to idle after a short success window. Manual
 * saves reuse the same API contract as the debounced autosave, while the
 * debounced path intentionally serializes the latest draft snapshot so the save
 * reflects the user's most recent edit rather than an older closure.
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
  const savedIndicatorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMounted = useRef(true);
  const configRef = useRef<CustomizationConfig>(DEFAULT_CONFIG);
  const savedSnapshotRef = useRef<CustomizationConfig>(DEFAULT_CONFIG);
  const saveRequestId = useRef(0);
  const networkSwitchRequestId = useRef(0);
  const isSwitchingNetworkRef = useRef(false);
=======

  // Load draft on mount
  useEffect(() => {
    isMounted.current = true;
    let cancelled = false;

    async function loadDraft() {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetch(`/api/drafts/${templateId}`);
        if (res.status === 404) {
          // No draft yet — use defaults
          if (!cancelled) setLoading(false);
          return;
        }
        if (!res.ok) throw new Error(`Failed to load draft (${res.status})`);
        const draft = await res.json();
        if (!cancelled) {
          const cfg: CustomizationConfig = draft.customizationConfig ?? DEFAULT_CONFIG;
          configRef.current = cfg;
          savedSnapshotRef.current = cfg;
          setConfigState(cfg);
          setSavedSnapshot(cfg);
        }
      } catch (err: any) {
        if (!cancelled) setLoadError(err?.message ?? 'Failed to load draft');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadDraft();
    return () => {
      cancelled = true;
      isMounted.current = false;
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      if (savedIndicatorTimer.current) clearTimeout(savedIndicatorTimer.current);
    };
  }, [templateId]);

  const isDirty = !deepEqual(config, savedSnapshot);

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
      if (savedIndicatorTimer.current) {
        clearTimeout(savedIndicatorTimer.current);
        savedIndicatorTimer.current = null;
      }
      const requestId = ++saveRequestId.current;
      setSaveState('saving');
      setSaveError(null);
      try {
        const res = await fetch(`/api/drafts/${templateId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(configToSave),
        });
        if (!res.ok) {
          const err = new Error(sanitizeSaveError(res.status)) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        if (isMounted.current && requestId === saveRequestId.current) {
          savedSnapshotRef.current = configToSave;
          setSavedSnapshot(configToSave);
          setSaveState('saved');
          setSaveError(null);
          // Reset to idle after 2 s so the "Saved" indicator fades
          savedIndicatorTimer.current = setTimeout(() => {
            if (isMounted.current) setSaveState('idle');
          }, 2000);
        }
      } catch (err: any) {
        if (isMounted.current && requestId === saveRequestId.current) {
          setSaveState('error');
          setSaveError(sanitizeSaveError(err?.status));
        }
      }
    },
    [templateId],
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
      setSaveState('idle');
      setSaveError(null);

      // Debounced auto-save
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = setTimeout(() => {
        autoSaveTimer.current = null;
        const snapshot = next;
        const requestId = ++saveRequestId.current;
        setSaveState('saving');
        setSaveError(null);
        fetch(`/api/drafts/${templateId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(snapshot),
        })
          .then((res) => {
            if (!res.ok) {
              const err = new Error(sanitizeSaveError(res.status)) as Error & { status?: number };
              err.status = res.status;
              throw err;
            }
            if (isMounted.current && requestId === saveRequestId.current) {
              savedSnapshotRef.current = snapshot;
              setSavedSnapshot(snapshot);
              setSaveState('saved');
              setSaveError(null);
              if (savedIndicatorTimer.current) clearTimeout(savedIndicatorTimer.current);
              savedIndicatorTimer.current = setTimeout(() => {
                if (isMounted.current) setSaveState('idle');
              }, 2000);
            }
          })
          .catch((err: any) => {
            if (isMounted.current && requestId === saveRequestId.current) {
              setSaveState('error');
              setSaveError(sanitizeSaveError(err?.status));
            }
          });
      }, AUTO_SAVE_DELAY_MS);
    },
    [templateId],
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

      try {
        const res = await fetch(`/api/drafts/${templateId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(optimisticConfig),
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
          if (savedIndicatorTimer.current) clearTimeout(savedIndicatorTimer.current);
          savedIndicatorTimer.current = setTimeout(() => {
            if (isMounted.current) setSaveState('idle');
          }, 2000);
        }
        return true;
      } catch (err: any) {
        if (isMounted.current && requestId === networkSwitchRequestId.current) {
          // Roll back to the previous network on any failure.
          configRef.current = previousConfig;
          setConfigState(previousConfig);
          setNetworkSwitchError(sanitizeSaveError(err?.status));
        }
        return false;
      } finally {
        if (requestId === networkSwitchRequestId.current) {
          isSwitchingNetworkRef.current = false;
          if (isMounted.current) setIsSwitchingNetwork(false);
        }
      }
    },
    [templateId],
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
