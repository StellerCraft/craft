import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { withAuth } from '@/lib/api/with-auth';
import { ApiVersionRouter } from '@/lib/api/versioning';
import { getEntitlements } from '@/lib/stripe/pricing';
import { isDraining } from '@/lib/shutdown-manager';
import type { SubscriptionTier } from '@craft/types';
import {
  validateCustomizationConfig,
  validateStellarEndpoints,
} from '@/lib/customization/validate';
import { withIdempotency } from '@/lib/api/idempotency';
import { checkDeploymentRateLimit } from '@/lib/api/deployment-rate-limit';

const CURSOR_SEPARATOR = ':';
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}${CURSOR_SEPARATOR}${id}`, 'utf-8').toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) {
    return null;
  }
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf-8');
    const sepIndex = decoded.indexOf(CURSOR_SEPARATOR);
    if (sepIndex <= 0) return null;
    const createdAt = decoded.slice(0, sepIndex);
    const id = decoded.slice(sepIndex + 1);
    if (!createdAt || !id) return null;
    if (!ISO_TIMESTAMP_RE.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
      return null;
    }
    if (!UUID_RE.test(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

type RequestBody = {
  templateId: string;
  customizationConfig?: unknown;
  name?: string;
};

function normalizeRequestBody(raw: unknown): RequestBody | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;

  if (!b.templateId || typeof b.templateId !== 'string') return null;
  if ('name' in b && typeof b.name !== 'string') return null;

  return {
    templateId: b.templateId as string,
    customizationConfig: b.customizationConfig,
    name: typeof b.name === 'string' ? b.name : undefined,
  };
}

// ── Versioned Router ─────────────────────────────────────────────────────────

const deploymentRouter = new ApiVersionRouter({
  supportedVersions: ['v1'],
  currentVersion: 'v1',
});

// GET /api/deployments — list user's deployments (v1)
deploymentRouter.register('GET', {
  supportedVersions: ['v1'],
  handler: async (req: NextRequest, { supabase, user }: any) => {
    const url = new URL(req.url);
    const cursorParam = url.searchParams.get('cursor');

    const limitParam = url.searchParams.get('limit');
    const parsedLimit = parseInt(limitParam ?? '20', 10);
    if (Number.isNaN(parsedLimit) || parsedLimit < 1) {
      return NextResponse.json(
        { error: 'Invalid limit parameter. Must be an integer greater than or equal to 1.' },
        { status: 400 },
      );
    }
    const limit = Math.min(parsedLimit, 100);

    const directionParam = url.searchParams.get('direction');
    const direction = directionParam ?? 'next';
    if (direction !== 'next' && direction !== 'prev') {
      return NextResponse.json(
        { error: "Invalid direction parameter. Must be 'next' or 'prev'." },
        { status: 400 },
      );
    }

    let cursor: { createdAt: string; id: string } | null = null;
    if (cursorParam !== null) {
      cursor = decodeCursor(cursorParam);
      if (!cursor) {
        return NextResponse.json(
          { error: 'Invalid cursor parameter.' },
          { status: 400 },
        );
      }
    }

    const ascending = direction === 'prev';

    let query = supabase
      .from('deployments')
      .select('id, name, status, template_id, created_at, updated_at, deployed_at, deployment_url')
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .order('created_at', { ascending })
      .order('id', { ascending })
      .limit(limit + 1);

    if (cursor) {
      const op = ascending ? 'gt' : 'lt';
      query = query.or(
        `created_at.${op}.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.${op}.${cursor.id})`,
      );
    }

    const { data: deployments, error } = await query;

    if (error) {
      return NextResponse.json(
        { error: 'Failed to fetch deployments' },
        { status: 500 },
      );
    }

    const items = deployments ?? [];
    const hasMore = items.length > limit;
    const pageItems = hasMore ? items.slice(0, limit) : items;
    const orderedItems = ascending ? [...pageItems].reverse() : pageItems;

    const nextCursor = hasMore && orderedItems.length > 0
      ? encodeCursor(
          orderedItems[orderedItems.length - 1].created_at,
          orderedItems[orderedItems.length - 1].id,
        )
      : null;

    const prevCursor = cursor && orderedItems.length > 0
      ? encodeCursor(orderedItems[0].created_at, orderedItems[0].id)
      : null;

    return NextResponse.json({
      deployments: orderedItems.map((d: any) => ({
        id: d.id,
        name: d.name,
        status: d.status,
        templateId: d.template_id,
        createdAt: d.created_at,
        updatedAt: d.updated_at,
        deployedAt: d.deployed_at,
        deploymentUrl: d.deployment_url,
      })),
      pagination: {
        nextCursor,
        prevCursor,
        hasMore,
        limit,
      },
    });
  },
});

// POST /api/deployments — create deployment (v1)
deploymentRouter.register('POST', {
  supportedVersions: ['v1'],
  handler: async (req: NextRequest, { supabase, user }: any) => {
    if (isDraining()) {
      return NextResponse.json(
        { error: 'Server is shutting down. Please retry shortly.' },
        { status: 503, headers: { 'Retry-After': '30' } },
      );
    }

    // ── Sliding window rate limit ───────────────────────────────────────────
    const rateTier = ((await supabase
      .from('profiles')
      .select('subscription_tier')
      .eq('id', user.id)
      .single()
      .then((r: any) => r.data?.subscription_tier)) ?? 'free') as SubscriptionTier;

    const rateLimit = await checkDeploymentRateLimit(supabase, user.id, rateTier);

    if (!rateLimit.allowed) {
      return NextResponse.json(
        {
          error: 'Too many deployment requests. Please try again later.',
          retryAfterSeconds: rateLimit.retryAfterSeconds,
          resetAt: rateLimit.resetAt,
          escalated: rateLimit.escalated,
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(rateLimit.retryAfterSeconds),
            'X-RateLimit-Limit': String(rateLimit.limit),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': String(Math.ceil(rateLimit.resetAt / 1_000)),
          },
        },
      );
    }

    let body: RequestBody;
    try {
      const raw = await req.json();
      const normalized = normalizeRequestBody(raw);
      if (!normalized) {
        return NextResponse.json(
          { error: 'Invalid request body' },
          { status: 400 },
        );
      }
      body = normalized;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    // Verify template exists and is active
    const { data: template, error: tplErr } = await supabase
      .from('templates')
      .select('id, name')
      .eq('id', body.templateId)
      .eq('is_active', true)
      .single();

    if (tplErr || !template) {
      return NextResponse.json({ error: 'Template not found' }, { status: 404 });
    }

    // Enforce deployment count limit based on subscription tier
    const { data: profile } = await supabase
      .from('profiles')
      .select('subscription_tier')
      .eq('id', user.id)
      .single();

    const tier = ((profile?.subscription_tier as SubscriptionTier) ?? 'free');
    const { maxDeployments } = getEntitlements(tier);

    if (maxDeployments !== -1) {
      const { count } = await supabase
        .from('deployments')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id)
        .is('deleted_at', null);

      if ((count ?? 0) >= maxDeployments) {
        return NextResponse.json(
          {
            error: `Deployment limit reached. Your ${tier} plan allows ${maxDeployments} active deployment${maxDeployments !== 1 ? 's' : ''}.`,
            upgradeUrl: '/pricing',
          },
          { status: 403 },
        );
      }
    }

    const customization = body.customizationConfig ?? {};

    // Validate customization config shape and business rules
    const validation = validateCustomizationConfig(customization);
    if (!validation.valid) {
      return NextResponse.json(
        { error: 'Invalid customization config', details: validation.errors },
        { status: 422 },
      );
    }

    // Validate stellar endpoints reachability (async). If invalid, return details.
    try {
      const endpointValidation = await validateStellarEndpoints(
        customization as any,
        { timeout: 3000 },
      );
      if (!endpointValidation.valid) {
        return NextResponse.json(
          {
            error: 'Invalid customization endpoints',
            details: endpointValidation.errors,
          },
          { status: 422 },
        );
      }
    } catch (err: any) {
      // Treat connectivity errors as transient server errors
      return NextResponse.json(
        { error
