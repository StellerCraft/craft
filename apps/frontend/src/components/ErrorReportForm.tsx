import { useState, useRef, useEffect, useCallback } from 'react';
import { X, AlertTriangle, Send, Loader2 } from 'lucide-react';
import { useErrorReport } from '../hooks/useErrorReport';
import type { ErrorReportContext } from '../types/errorReport';

interface ErrorReportFormProps {
  isOpen: boolean;
  onClose: () => void;
  context?: ErrorReportContext;
  onSubmit?: (message: string) => Promise<void> | void;
}

const MAX_DESCRIPTION_LENGTH = 2000;
const MIN_DESCRIPTION_LENGTH = 10;

type FieldErrors = { description?: string };

function normalizeDescription(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

function validateDescription(value: string): FieldErrors {
  const normalized = normalizeDescription(value);
  if (normalized.length === 0) {
    return { description: 'Please describe what went wrong.' };
  }
  if (normalized.length < MIN_DESCRIPTION_LENGTH) {
    return { description: `Description must be at least ${MIN_DESCRIPTION_LENGTH} characters.` };
  }
  if (normalized.length > MAX_DESCRIPTION_LENGTH) {
    return { description: `Description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer.` };
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(normalized)) {
    return { description: 'Description contains unsupported characters.' };
  }
  return {};
}

function describeSubmitError(err: unknown): string {
  const fallback = 'Failed to submit error report. Please try again.';
  if (!err) return fallback;
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const message = raw.toLowerCase();
  if (message.includes('timeout') || message.includes('timed out')) {
    return 'The request timed out. Please check your connection and try again.';
  }
  if (message.includes('denied') || message.includes('forbidden') || message.includes('unauthorized') || message.includes('403') || message.includes('401')) {
    return 'You do not have permission to submit this report.';
  }
  return raw || fallback;
}

export function ErrorReportForm({ isOpen, onClose, context, onSubmit }: ErrorReportFormProps) {
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<'idle' | 'submitting' | 'success' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [confirmClose, setConfirmClose] = useState(false);
  const { submitReport } = useErrorReport();
  const backdropRef = useRef<HTMLDivElement>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      setDescription('');
      setStatus('idle');
      setErrorMessage(null);
      setFieldErrors({});
      setConfirmClose(false);
      submittingRef.current = false;
    }
  }, [isOpen]);

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target !== backdropRef.current) return;
      if (status === 'submitting') return;
      if (description.trim().length > 0 && !confirmClose) {
        setConfirmClose(true);
        return;
      }
      onClose();
    },
    [status, description, confirmClose, onClose],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || status === 'submitting') return;
    const normalized = normalizeDescription(description);
    const errors = validateDescription(normalized);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setStatus('idle');
      setErrorMessage(null);
      return;
    }
    submittingRef.current = true;
    setStatus('submitting');
    setErrorMessage(null);
    try {
      if (onSubmit) {
        await onSubmit(normalized);
      } else {
        await submitReport({ description: normalized, context });
      }
      setStatus('success');
      setDescription('');
      setFieldErrors({});
      onClose();
    } catch (err) {
      setStatus('error');
      setErrorMessage(describeSubmitError(err));
    } finally {
      submittingRef.current = false;
    }
  };

  if (!isOpen) return null;

  return (
    <div
      ref={backdropRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={handleBackdropClick}
      role="presentation"
    >
      <div
        className="w-full max-w-lg rounded-lg bg-white p-6 shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="error-report-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start justify-between">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-amber-500" />
            <h2 id="error-report-title" className="text-lg font-semibold text-gray-900">
              Report an Error
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={status === 'submitting'}
            className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 disabled:cursor-not-allowed disabled:opacity-50"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" aria-label="Error report form">
          <div>
            <label htmlFor="error-description" className="mb-1 block text-sm font-medium text-gray-700">
              Description
            </label>
            <textarea
              id="error-description"
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setConfirmClose(false);
                if (fieldErrors.description) {
                  setFieldErrors((prev) => ({ ...prev, description: undefined }));
                }
                if (status === 'error') {
                  setStatus('idle');
                  setErrorMessage(null);
                }
              }}
              disabled={status === 'submitting'}
              rows={5}
              maxLength={MAX_DESCRIPTION_LENGTH}
              aria-invalid={fieldErrors.description ? true : undefined}
              aria-describedby={fieldErrors.description ? 'error-description-error' : undefined}
              className="w-full rounded-md border border-gray-300 p-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50"
              placeholder="Describe what went wrong..."
            />
            {fieldErrors.description && (
              <p id="error-description-error" role="alert" className="mt-1 text-sm text-red-600">
                {fieldErrors.description}
              </p>
            )}
          </div>

          {confirmClose && (
            <p className="text-sm text-amber-600">
              You have unsent text. Click the backdrop again to discard it.
            </p>
          )}

          {status === 'success' && (
            <p role="status" className="text-sm text-green-600">
              <span aria-hidden="true">✅</span> Report sent successfully.
            </p>
          )}

          {errorMessage && (
            <p role="alert" className="text-sm text-red-600">
              <span aria-hidden="true">✕</span> {errorMessage}
            </p>
          )}

          {status === 'error' && (
            <p className="text-sm text-gray-600">
              Your text has been kept. You can retry submitting it.
            </p>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={status === 'submitting'}
              className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={status === 'submitting' || normalizeDescription(description).length === 0}
              className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {status === 'submitting' ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Submitting...
                </>
              ) : status === 'error' ? (
                <>
                  <Send className="h-4 w-4" />
                  Retry
                </>
              ) : (
                <>
                  <Send className="h-4 w-4" />
                  Submit
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
