# Supabase Edge Functions

This directory contains Supabase Edge Functions for the CRAFT platform, including cross-region authentication services, health checks, and intelligent routing.

## Dependency Pinning

Edge functions import `@supabase/supabase-js` from esm.sh. To avoid supply-chain surprises from floating major tags, the import is pinned to an exact version that matches `apps/backend/package.json`:

```
https://esm.sh/@supabase/supabase-js@2.49.4
```

This pinned URL is recorded in `import_map.json` (as the `@supabase/supabase-js` specifier) so all functions resolve the same exact version. When bumping `@supabase/supabase-js` in `apps/backend/package.json`, update both `import_map.json` and the import in `regional-auth/auth-utils.ts` to the same exact version.

## Directory Structure

```
functions/
├── import_map.json                          # Deno import mappings
├── regional-auth/                           # Regional authentication services
│   ├── auth-utils.ts                       # Shared auth utilities
│   ├── sign-up.ts                          # User registration edge function
│   ├── sign-up-validation.ts               # Sign-up request validation and profile construction
│   ├── sign-in.ts                          # User authentication edge function
│   ├── token-refresh.ts                    # Token refresh edge function
│   ├── consistency-validators.ts           # State consistency checking
│   └── regional-auth.test.ts              # Auth function tests
├── regional-health-check/                  # Regional health monitoring
│   ├── index.ts                            # Health check edge function
│   └── health-check.test.ts               # Health check tests
└── regional-router/                        # Intelligent request routing
    └── index.ts                            # Regional router edge function
```

## Edge Functions

### Regional Auth Functions

#### Sign-Up (`regional-auth/sign-up.ts`)

Creates new user accounts with cross-region state synchronization.

**Endpoint**: `POST /functions/v1/regional-auth-sign-up`

**Request**:
```json
{
  "email": "user@example.com",
  "password": "SecurePassword123",
  "metadata": {
    "firstName": "John",
    "lastName": "Doe"
  }
}
```

**Response**:
```json
{
  "success": true,
  "data": {
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "email": "user@example.com",
    "createdAt": "2026-05-28T10:30:00Z"
  },
  "metadata": {
    "region": "us-east",
    "processingTime": 145,
    "requestId": "auth-1716883800000-abc123"
  }
}
```

**Features**:
- Request validation: body must be a JSON object, `email`/`password` must be non-empty strings, `metadata` (optional) must be an object. Malformed input returns `400` with `INVALID_REQUEST`, `MISSING_FIELDS`, `INVALID_EMAIL`, or `WEAK_PASSWORD`
- Email format validation
- Password strength validation (minimum 8 characters)
- Cross-region profile synchronization
- Subscription tier assignment (default: free). `metadata` cannot set server-owned profile fields (`id`, `subscription_tier`, `created_at`, `region`); those are ignored
- Audit logging

#### Sign-In (`regional-auth/sign-in.ts`)

Authenticates users with automatic region detection and failover.

**Endpoint**: `POST /functions/v1/regional-auth-sign-in`

**Request**:
```json
{
  "email": "user@example.com",
  "password": "SecurePassword123",
  "region": "eu-west"  // Optional: override detected region
}
```

**Response**:
```json
{
  "success": true,
  "data": {
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "email": "user@example.com",
    "accessToken": "eyJhbGciOiJIUzI1NiIs...",
    "refreshToken": "refresh_token_xyz789...",
    "expiresIn": 3600,
    "region": "us-east"
  },
  "metadata": {
    "region": "us-east",
    "processingTime": 92,
    "requestId": "auth-1716883800000-def456"
  }
}
```

**Features**:
- Automatic region detection from request headers
- Regional failover support
- JWT token validation
- Cross-region authentication
- Detailed error reporting

**Error responses**:

| HTTP | `error.code` | When |
|------|--------------|------|
| 400 | `INVALID_REQUEST` | Body is not valid JSON or not a JSON object, or `email`/`password` is not a string |
| 400 | `MISSING_FIELDS` | `email` or `password` is missing or empty |
| 401 | `AUTH_FAILED` | Every region rejected the credentials |
| 401 | `TOKEN_ERROR` | Issued token failed verification |
| 503 | `SERVICE_UNAVAILABLE` | At least one region was unreachable or returned an unexpected response and no region signed the user in. Retry the request. |
| 500 | `INTERNAL_ERROR` | Unexpected server error |

An unsupported `region` value is ignored and the detected region is used.

> **Behaviour change:** previously, a region outage during sign-in was reported as `401 AUTH_FAILED`. Clients that treat `401` as "wrong password" should now handle `503 SERVICE_UNAVAILABLE` as retryable. Rollback: revert `regional-auth/sign-in.ts` and remove `regional-auth/sign-in-resolution.ts`; no data or schema changes are involved.

#### Token Refresh (`regional-auth/token-refresh.ts`)

Refreshes expired access tokens with cross-region support.

**Endpoint**: `POST /functions/v1/regional-auth-token-refresh`

**Request**:
```json
{
  "refreshToken": "refresh_token_xyz789...",
  "region": "eu-west"  // Optional
}
```

**Response**:
```json
{
  "success": true,
  "data": {
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "accessToken": "eyJhbGciOiJIUzI1NiIs...",
    "refreshToken": "new_refresh_token...",
    "expiresIn": 3600,
    "region": "us-east"
  },
  "metadata": {
    "region": "us-east",
    "processingTime": 78,
    "requestId": "auth-1716883800000-ghi789"
  }
}
```

**Features**:
- Token refresh with validation
- Regional failover for refresh tokens
- New JWT token generation
- Token consistency verification

**Refresh token races**: refresh tokens are single-use. Concurrent requests in the same function instance that carry the same refresh token share one upstream refresh and receive the same result. A provider rejection of the token (`Invalid Refresh Token`, `Refresh Token Not Found`, `Refresh Token Already Used`, `Token expired`) is final and returns `401 REFRESH_FAILED` without trying other regions, since a lagging region could otherwise issue a session from a spent token. Transport or region errors still fall through to the next region. Coalescing is per instance only; concurrent requests that land on different instances are not coordinated, so clients should refresh once and reuse the rotated token.

**Rollback**: no stored state changes. Reverting the commit restores the previous per-request refresh behavior.

### Health Check (`regional-health-check/index.ts`)

Monitors regional Supabase instance health and availability.

**Endpoint**: `GET /functions/v1/regional-health-check`

**Query Parameters**:
- `region`: Check specific region (us-east, eu-west, ap-southeast)
- `detailed`: Include detailed health information (true/false)

**Response** (all regions healthy):
```json
{
  "timestamp": "2026-05-28T10:30:00Z",
  "regions": [
    {
      "region": "us-east",
      "healthy": true,
      "responseTime": 45,
      "details": {
        "database": true,
        "auth": true
      }
    },
    {
      "region": "eu-west",
      "healthy": true,
      "responseTime": 73,
      "details": {
        "database": true,
        "auth": true
      }
    },
    {
      "region": "ap-southeast",
      "healthy": true,
      "responseTime": 82,
      "details": {
        "database": true,
        "auth": true
      }
    }
  ],
  "healthyRegions": ["us-east", "eu-west", "ap-southeast"],
  "allHealthy": true
}
```

**Features**:
- Database connectivity monitoring
- Auth service health checks
- Response time metrics
- Per-region or aggregate health status
- 10-second cache for performance

### Regional Router (`regional-router/index.ts`)

Intelligently routes requests to the nearest healthy region.

**Endpoint**: `POST /router/{service}/{path}`

`handleRouting()` treats `pathSegments[1]` (the first segment after `/router`) as the **literal deployed edge function name** and forwards to `/functions/v1/{service}/{path}` — it does not split a generic `auth` service from an operation name. `{service}` must therefore equal a real deployed function such as `regional-auth-sign-in`, not `auth`.

**Worked example** — routing to the `regional-auth-sign-in` function:

Request:
```
POST /router/regional-auth-sign-in
```

`pathSegments` = `['router', 'regional-auth-sign-in']`, so `service = 'regional-auth-sign-in'` and `servicePathSegments = []`. This resolves to the forwarded URL:
```
https://<selected-region>.functions.supabase.co/functions/v1/regional-auth-sign-in/
```
(the trailing slash comes from joining an empty `servicePathSegments` array; it's harmless since the `regional-auth-*` functions don't expect additional path segments.)

**Operations** — the deployed function names to route to, since there is no generic `auth` service:
- `POST /router/regional-auth-sign-in`
- `POST /router/regional-auth-sign-up`
- `POST /router/regional-auth-token-refresh`

**Health probes**: before routing, the router probes each region's `regional-health-check` with `?region={region}` and treats the region as healthy only if that region appears in `healthyRegions`. Each probe is bounded by `REGION_HEALTH_PROBE_TIMEOUT_MS` (default `2000`); invalid values fall back to the default. A non-2xx status, malformed body, timeout, or network error marks only that region unhealthy.

**Endpoint ordering**: healthy regions come first, then the detected region, then lower `priority` values, then region name (ascending). The order is the same regardless of the order regions are configured in.

**Info endpoint** (get the routing decision without forwarding): triggered when `pathSegments[2] === 'info'` (i.e. a third path segment after `/router/{service}`) or when the query string includes `?info=true`, e.g.:
```
GET /router/regional-auth-sign-in/info
GET /router/regional-auth-sign-in?info=true
```

**Request Headers**:
- `cf-ipcountry`: Cloudflare country code (auto-detected). Only exact codes in the EU-West or AP-Southeast country lists are used; anything else falls through to the next signal.
- `x-timezone`: User timezone (fallback detection). Only `GMT`, `Europe/<zone>` (EU-West), and `Asia/<zone>` or `Australia/<zone>` (AP-Southeast) are honored, with at most 64 characters and no extra path segments. Values such as `GMT+8` or `EuropeEvil` are ignored. Client-supplied, so it is a hint, not proof of location.
- `x-region-override`: Force specific region (us-east, eu-west, ap-southeast). Unsupported values are ignored. Client-supplied by design, so it is not an authorization boundary.

**Response Headers**:
- `x-served-by-region`: Region that handled the request
- `x-routing-metadata`: JSON with routing decision details

**Features**:
- Automatic region detection from IP/headers
- Health-based routing
- Latency optimization
- Failover to secondary regions
- Transparent request forwarding

## Shared Utilities

### Auth Utils (`regional-auth/auth-utils.ts`)

Provides shared utilities for all auth operations:

```typescript
// Get regional Supabase client
getRegionalSupabaseClient(region: string): SupabaseClient

// Get admin client for privileged operations
getRegionalSupabaseAdmin(region: string): SupabaseClient

// Detect region from request
detectRegionFromRequest(req: Request): string

// Create standardized response
createAuthResponse<T>(success: boolean, context: RegionalAuthContext, data?: T): AuthResponse<T>

// Verify JWT across regions
verifyRegionalJWT(token: string, region: string): Promise<TokenVerification>

// Sync profile across regions
syncUserProfileAcrossRegions(userId: string, sourceRegion: string): Promise<SyncResult>

// Log audit event
logAuthEvent(userId: string | null, eventType: string, region: string, requestId: string): Promise<void>
```

### Consistency Validators (`regional-auth/consistency-vali

/* … truncated 4498 chars — edit only what you need near the top … */
