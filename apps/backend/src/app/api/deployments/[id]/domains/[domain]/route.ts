/**
 * DELETE /api/deployments/[id]/domains/[domain]
 *
 * Removes a custom domain from a deployment: deletes it from the Vercel
 * project and clears the custom_domain field in the database when it matches.
 *
 * Authentication & ownership:
 *   Requires a valid session (401) and ownership of the deployment (403).
 *
 * Responses:
 *   200 — Domain removed successfully; includes `aliasesMatched` count
 *   404 — Deployment not found or no Vercel project configured
 *   401 — Not authenticated
 *   403 — Not authorized for this deployment
 *   500 — Unexpected error
 *
 * Feature: domain-deletion
 */

import { NextRequest, NextResponse } from 'next/server';
import { withDeploymentAuth } from '@/lib/api/with-auth';
import { VercelDomainLifecycleService } from '@/services/vercel-domain-lifecycle.service';

const lifecycleService = new VercelDomainLifecycleService();

/**
 * Normalizes a domain path parameter: trims whitespace and lowercases.
 * Returns null when the value is empty or obviously malformed.
 */
function normalizeDomain(raw: string | undefined | null): string | null {
    if (typeof raw !== 'string') return null;
    const normalized = raw.trim().toLowerCase();
    if (!normalized) return null;
    // Reject whitespace, control characters, and path separators.
    if (/[\s/\\]/.test(normalized)) return null;
    return normalized;
}

/**
 * Detects whether a lifecycle failure is a timeout or otherwise retryable.
 * Inspects only generic, non-sensitive signals — never provider payloads.
 */
function isRetryableFailure(result: {
    partialFailureReason?: string;
    retryable?: boolean;
    timedOut?: boolean;
}): boolean {
    if (result.retryable || result.timedOut) return true;
    const reason = (result.partialFailureReason ?? '').toLowerCase();
    return reason.includes('timeout') || reason.includes('timed out') || reason.includes('retry');
}

export const DELETE = withDeploymentAuth<{ id: string; domain: string }>(
    async (_req: NextRequest, { params, supabase }) => {
        const domain = normalizeDomain(params.domain);
        if (!domain) {
            return NextResponse.json({ error: 'Invalid domain' }, { status: 400 });
        }

        const { data: deployment, error } = await supabase
            .from('deployments')
            .select('vercel_project_id, custom_domain')
            .eq('id', params.id)
            .single();

        if (error || !deployment) {
            return NextResponse.json({ error: 'Deployment not found' }, { status: 404 });
        }

        if (!deployment.vercel_project_id) {
            return NextResponse.json(
                { error: 'No Vercel project configured for this deployment' },
                { status: 404 },
            );
        }

        const storedDomain =
            typeof deployment.custom_domain === 'string'
                ? deployment.custom_domain.trim().toLowerCase()
                : null;

        const result = await lifecycleService.removeDomainWithCleanup(
            domain,
            deployment.vercel_project_id,
        );

        // Already-removed domains are an idempotent success no-op.
        const alreadyRemoved =
            !result.success &&
            typeof result.partialFailureReason === 'string' &&
            /not\s*found|already\s*removed|does\s*not\s*exist/i.test(result.partialFailureReason);

        if (!result.success && !alreadyRemoved) {
            const retryable = isRetryableFailure(result);
            return NextResponse.json(
                {
                    error: retryable
                        ? 'Domain removal timed out or is temporarily unavailable; please retry'
                        : 'Failed to remove domain',
                    retryable,
                },
                { status: retryable ? 503 : 500 },
            );
        }

        // Clear the stored custom_domain only when the normalized domain matches.
        if (storedDomain && storedDomain === domain) {
            await supabase
                .from('deployments')
                .update({ custom_domain: null })
                .eq('id', params.id);
        }

        return NextResponse.json({
            domain,
            deleted: true,
            aliasesMatched: result.aliasesMatched ?? 0,
            ...(alreadyRemoved && { alreadyRemoved: true }),
            ...(result.partialFailure &&
                !alreadyRemoved && {
                    partialFailure: true,
                    partialFailureReason: result.partialFailureReason,
                }),
        });
    },
);
