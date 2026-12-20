'use client';

import { useCallback, useRef, useState } from 'react';
import { ViewportClass, CustomizationConfig, PreviewData } from '@craft/types';
import { previewService } from '@/services/preview.service';

interface UsePreviewServiceReturn {
  generatePreview: (customization: CustomizationConfig, viewport: ViewportClass) => Promise<PreviewData>;
  refreshPreview: (customization: CustomizationConfig, viewport: ViewportClass) => Promise<PreviewData>;
  isLoading: boolean;
  error: string | null;
}

const VALID_VIEWPORTS: readonly ViewportClass[] = ['desktop', 'tablet', 'mobile'];

const PREVIEW_ERROR_MESSAGES = {
  invalidInput: 'Preview configuration is invalid or incomplete.',
  empty: 'Preview configuration is empty.',
  malformed: 'Preview data could not be read.',
  denied: 'You do not have access to generate this preview.',
  timeout: 'Preview generation timed out. Please try again.',
  retry: 'Preview generation failed. Please try again.',
  superseded: 'Preview refresh superseded by a newer request',
} as const;

function createPreviewError(message: string, name = 'PreviewError'): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeCustomization(customization: CustomizationConfig): CustomizationConfig {
  if (!customization || typeof customization !== 'object' || Array.isArray(customization)) {
    throw createPreviewError(PREVIEW_ERROR_MESSAGES.invalidInput, 'ValidationError');
  }

  const entries = Object.entries(customization as Record<string, unknown>);
  if (entries.length === 0) {
    throw createPreviewError(PREVIEW_ERROR_MESSAGES.empty, 'ValidationError');
  }

  for (const [key, value] of entries) {
    if (!isNonEmptyString(key)) {
      throw createPreviewError(PREVIEW_ERROR_MESSAGES.invalidInput, 'ValidationError');
    }
    if (value === undefined || value === null) {
      throw createPreviewError(PREVIEW_ERROR_MESSAGES.invalidInput, 'ValidationError');
    }
  }

  return { ...customization };
}

function normalizeViewport(viewport: ViewportClass): ViewportClass {
  if (!VALID_VIEWPORTS.includes(viewport)) {
    throw createPreviewError(PREVIEW_ERROR_MESSAGES.invalidInput, 'ValidationError');
  }
  return viewport;
}

function normalizePreviewData(previewData: unknown): PreviewData {
  if (!previewData || typeof previewData !== 'object' || Array.isArray(previewData)) {
    throw createPreviewError(PREVIEW_ERROR_MESSAGES.malformed, 'MalformedPreviewError');
  }
  return previewData as PreviewData;
}

function mapPreviewError(err: unknown): Error {
  if (err instanceof Error && err.name === 'AbortError') {
    return createPreviewError(PREVIEW_ERROR_MESSAGES.superseded, 'AbortError');
  }

  const status =
    typeof err === 'object' && err !== null
      ? (err as { status?: unknown; statusCode?: unknown }).status ??
        (err as { statusCode?: unknown }).statusCode
      : undefined;
  const name = err instanceof Error ? err.name : undefined;

  if (status === 401 || status === 403 || name === 'ForbiddenError' || name === 'UnauthorizedError') {
    return createPreviewError(PREVIEW_ERROR_MESSAGES.denied, 'DeniedError');
  }
  if (status === 408 || status === 504 || name === 'TimeoutError') {
    return createPreviewError(PREVIEW_ERROR_MESSAGES.timeout, 'TimeoutError');
  }
  if (name === 'ValidationError' || name === 'MalformedPreviewError') {
    return createPreviewError(
      err instanceof Error ? err.message : PREVIEW_ERROR_MESSAGES.invalidInput,
      name
    );
  }
  if (status === 429 || status === 500 || status === 502 || status === 503 || name === 'RetryableError') {
    return createPreviewError(PREVIEW_ERROR_MESSAGES.retry, 'RetryableError');
  }

  return createPreviewError(PREVIEW_ERROR_MESSAGES.retry, 'PreviewError');
}

export function usePreviewService(): UsePreviewServiceReturn {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const draftTokenRef = useRef(0);

  const runPreview = useCallback(
    async (
      customization: CustomizationConfig,
      viewport: ViewportClass,
      options: { supersede: boolean }
    ): Promise<PreviewData> => {
      const normalizedCustomization = normalizeCustomization(customization);
      const normalizedViewport = normalizeViewport(viewport);

      if (options.supersede) {
        abortRef.current?.abort();
      }

      const controller = new AbortController();
      abortRef.current = controller;
      const requestId = ++requestIdRef.current;
      const draftToken = ++draftTokenRef.current;

      setIsLoading(true);
      setError(null);

      try {
        const rawPreview = await Promise.resolve(
          previewService.generatePreview(normalizedCustomization, normalizedViewport) as PreviewData
        );

        if (
          controller.signal.aborted ||
          requestId !== requestIdRef.current ||
          draftToken !== draftTokenRef.current
        ) {
          throw createPreviewError(PREVIEW_ERROR_MESSAGES.superseded, 'AbortError');
        }

        const previewData = normalizePreviewData(rawPreview);
        return previewData;
      } catch (err) {
        const mapped = mapPreviewError(err);
        if (mapped.name !== 'AbortError' && requestId === requestIdRef.current) {
          setError(mapped.message);
        }
        throw mapped;
      } finally {
        if (requestId === requestIdRef.current) {
          setIsLoading(false);
        }
      }
    },
    []
  );

  const generatePreview = useCallback(
    (customization: CustomizationConfig, viewport: ViewportClass): Promise<PreviewData> =>
      runPreview(customization, viewport, { supersede: false }),
    [runPreview]
  );

  const refreshPreview = useCallback(
    (customization: CustomizationConfig, viewport: ViewportClass): Promise<PreviewData> =>
      runPreview(customization, viewport, { supersede: true }),
    [runPreview]
  );

  return {
    generatePreview,
    refreshPreview,
    isLoading,
    error,
  };
}
