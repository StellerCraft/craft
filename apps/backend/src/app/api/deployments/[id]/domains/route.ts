/**
 * POST /api/deployments/[id]/domains
 *
 * Adds a custom domain to a deployment and returns DNS configuration
 * instructions so the user can point their domain to the deployment.
 *
 * Authentication & ownership:
 *   Requires a valid session (401) and ownership of the deployment (403).
 *
 * Request body:
 *   { "customDomain": "app.example.com" }
 *
 * Responses:
 *   200 — Domain saved; DNS configuration returned
 *         { domain, records, providerInstructions, notes }
 *   400 — Missing or invalid domain
 *   401 — Not authenticated
 *   403 — Not authorized for this deployment
 *   404 — Deployment not found
 *   500 — Unexpected error
 *
 * Issue: #204
 * Branch: create-post-domain-configuration-api-route
 */

import { NextRequest, NextResponse } from 'next/server';
import { withDeploymentAuth } from '@/lib/api/with-auth';
import { validateCustomDomain } from '@/lib/customization/validate-domain';
import { generateDnsConfiguration } from '@/lib/dns/dns-configuration';

/**
 * In-flight guard keyed by deployment id + normalized domain.
 * Prevents concurrent or rapid retried POSTs from racing on the same
 * deployment/domain pair. Entries are removed once the request settles.
 */
const inFlightDomainSubmissions = new Map<string, Promise<NextResponse>>();

function normalizeDomainInput(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const normalized = raw.trim().toLowerCase();
    return normalized.length > 0 ? normalized : null;
}

function isUniquenessViolation(error: { message?: string; code?: string } | null): boolean {
    if (!error) return false;
    const message = error.message ?? '';
    return (
        error.code === '23505' ||
        message.includes('unique constraint') ||
        message.includes('duplicate key')
    );
}

export const POST = withDeploymentAuth(async (req: NextRequest, { params, supabase }) => {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const rawDomain = (body as Record<string, unknown>)?.customDomain;
    const normalizedDomain = normalizeDomainInput(rawDomain);

    if (!normalizedDomain) {
        return NextResponse.json(
            { error: 'Custom domain is required', field: 'customDomain', code: 'DOMAIN_REQUIRED' },
            { status: 400 },
        );
    }

    const validation = validateCustomDomain(normalizedDomain);

    if (!validation.valid) {
        return NextResponse.json(
            { error: validation.message, field: validation.field, code: validation.code },
            { status: 400 },
        );
    }

    const { domain } = validation;
    const guardKey = `${params.id}:${domain}`;

    const existingInFlight = inFlightDomainSubmissions.get(guardKey);
    if (existingInFlight) {
        return existingInFlight;
    }

    const submission = (async (): Promise<NextResponse> => {
        // Check current state of this deployment before writing.
        const { data: deployment, error: fetchError } = await supabase
            .from('deployments')
            .select('id, custom_domain')
            .eq('id', params.id)
            .maybeSingle();

        if (fetchError) {
            console.error(`[domains-post] Failed to load deployment ${params.id}:`, fetchError.message);
            return NextResponse.json({ error: 'Failed to save domain' }, { status: 500 });
        }

        if (!deployment) {
            return NextResponse.json({ error: 'Deployment not found' }, { status: 404 });
        }

        // Idempotent path: same domain already attached to this deployment.
        if (deployment.custom_domain === domain) {
            return NextResponse.json(generateDnsConfiguration(domain));
        }

        // Check whether another deployment already owns this domain.
        const { data: conflicting, error: conflictError } = await supabase
            .from('deployments')
            .select('id')
            .eq('custom_domain', domain)
            .neq('id', params.id)
            .maybeSingle();

        if (conflictError) {
            console.error(`[domains-post] Failed to check domain conflict for ${params.id}:`, conflictError.message);
            return NextResponse.json({ error: 'Failed to save domain' }, { status: 500 });
        }

        if (conflicting) {
            console.warn(`[domains-post] Domain conflict for deployment ${params.id}`);
            return NextResponse.json(
                { error: 'Domain already attached to another deployment', code: 'DOMAIN_CONFLICT' },
                { status: 409 },
            );
        }

        const { error: updateError } = await supabase
            .from('deployments')
            .update({ custom_domain: domain, updated_at: new Date().toISOString() })
            .eq('id', params.id);

        if (updateError) {
            if (isUniquenessViolation(updateError)) {
                console.warn(`[domains-post] Domain conflict for deployment ${params.id}`);
                return NextResponse.json(
                    { error: 'Domain already attached to another deployment', code: 'DOMAIN_CONFLICT' },
                    { status: 409 },
                );
            }
            console.error(`[domains-post] Failed to save domain for ${params.id}:`, updateError.message);
            return NextResponse.json({ error: 'Failed to save domain' }, { status: 500 });
        }

        return NextResponse.json(generateDnsConfiguration(domain));
    })();

    inFlightDomainSubmissions.set(guardKey, submission);
    try {
        return await submission;
    } finally {
        if (inFlightDomainSubmissions.get(guardKey) === submission) {
            inFlightDomainSubmissions.delete(guardKey);
        }
    }
});
