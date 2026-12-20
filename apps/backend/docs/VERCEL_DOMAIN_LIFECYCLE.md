# Vercel Domain Lifecycle

This document describes how domains attached to tombstoned deployments are handled and purged.

## Tombstoned deployment purge

When a deployment is tombstoned, its associated domain records are marked for purge. The purge job runs on a schedule and removes expired tombstoned deployment records.

### Edge cases

- **Empty state**: If there are no tombstoned deployments eligible for purge, the job exits successfully without error.
- **Malformed records**: Records with missing or invalid identifiers are skipped and logged without exposing internal payloads or PII.
- **Denied access**: The purge endpoint requires the configured cron authorization secret. Unauthorized requests receive a `401`/`403` response and no records are modified.
- **Timeout**: If the upstream provider call times out, the record is left in place for the next run rather than being marked purged.
- **Retry**: Failed purges are retried on subsequent runs. Purge operations are idempotent so repeated attempts are safe.

### Security

- Secrets, credentials, PII, and internal provider payloads must never be written to logs or returned in API responses.
- Error responses should be generic and must not leak internal state.

### Rollback

Tombstoned deployment records are soft-deleted until purge completes. If a purge run must be rolled back, restore the affected records from the tombstone state before the next scheduled run.

### Design Principles

1. **Zero modifications to VercelService** — lifecycle service delegates to existing methods
2. **Structured results, not exceptions** — domain-level errors return `{ success: false, error: "..." }`
3. **Partial failure handling** — cleanup errors are surfaced, not thrown
4. **Dependency injection** — narrow `VercelDomainClient` interface for testability

## Domain Lifecycle Phases

### 1. ADD — Register Domain with DNS Instructions

**Method:** `addDomainWithDns(domain: string, projectId: string)`

**Flow:**
1. Call Vercel API to register the domain on the project
2. Vercel begins TLS certificate provisioning immediately
3. Generate DNS records based on domain type:
   - **Apex domains** (e.g., `example.com`) → A + AAAA records
   - **Subdomains** (e.g., `app.example.com`) → CNAME record
4. Generate provider-specific instructions (Cloudflare, Namecheap, GoDaddy, Route 53)

**DNS Records:**

| Domain Type | Record Type | Host | Value | TTL |
|-------------|-------------|------|-------|-----|
| Apex | A | @ | 76.76.21.21 | 3600 |
| Apex | AAAA | @ | 2606:4700:4700::1111 | 3600 |
| Subdomain | CNAME | subdomain | cname.vercel-dns.com | 3600 |

**Result:**
```typescript
interface AddDomainWithDnsResult {
  success: boolean;
  domain: string;
  dnsRecords: DnsRecord[];
  providerInstructions: ProviderInstruction[];
  verificationRequirements?: DomainVerification[];
  error?: string;
}
```

**Example:**
```typescript
const result = await vercelDomainLifecycle.addDomainWithDns(
  'app.example.com',
  'prj_abc123'
);

if (result.success) {
  console.log('DNS Records:', result.dnsRecords);
  console.log('Instructions:', result.providerInstructions);
  // Display DNS setup instructions to user
} else {
  console.error('Failed to add domain:', result.error);
}
```

### 2. VERIFY — Check DNS Propagation and TLS Certificate

**Method:** `verifyDnsPropagation(domain: string, projectId: string)`

**Flow:**
1. Call Vercel's domain verification endpoint to check DNS ownership
2. If verified, check TLS certificate status
3. Return structured result with verification state and reason

**Certificate States:**
- `pending` — Vercel is provisioning the certificate
- `active` — Certificate is live and domain is ready
- `error` — Provisioning failed (DNS not propagated, CAA record issue, etc.)

**Result:**
```typescript
interface DnsPropagationResult {
  domain: string;
  verified: boolean;
  certState: CertificateState;
  requirements?: DomainVerification[];
  reason?: string;
}
```

**Verification Logic:**
```
Domain verified? ──┬─→ NO  → Return { verified: false, reason: "Domain ownership not verified" }
                   │
                   └─→ YES → Check certificate state
                              │
                              ├─→ active  → Return { verified: true, certState: "active" }
                              ├─→ pending → Return { verified: false, certState: "pending", reason: "TLS provisioning" }
                              └─→ error   → Return { verified: false, certState: "error", reason: cert.error }
```

**Example:**
```typescript
const result = await vercelDomainLifecycle.verifyDnsPropagation(
  'app.example.com',
  'prj_abc123'
);

if (result.verified) {
  console.log('✅ Domain is live with TLS certificate');
} else {
  console.log(`⏳ Not ready: ${result.reason}`);
  console.log(`Certificate state: ${result.certState}`);
}
```

**Polling Strategy:**
```typescript
async function pollUntilVerified(domain: string, projectId: string) {
  const maxAttempts = 60; // 5 minutes with 5-second intervals
  const intervalMs = 5000;

  for (let i = 0; i < maxAttempts; i++) {
    const result = await vercelDomainLifecycle.verifyDnsPropagation(domain, projectId);
    
    if (result.verified) {
      return { success: true, result };
    }

    if (result.certState === 'error') {
      return { success: false, error: result.reason };
    }

    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }

  return { success: false, error: 'Verification timeout' };
}
```

**Pending Propagation Edge Cases:**

When DNS records are still propagating, Vercel may report a `pending` certificate state
indefinitely or return transient errors. Callers must treat `pending` as a retryable state
and never as a terminal failure:

- **Empty requirements** — `requirements` may be `undefined` or `[]` while propagation is
  in flight. Do not assume a non-empty array; only surface requirements when present.
- **Malformed / missing cert state** — If the certificate payload is missing or contains an
  unrecognized state, treat it as `pending` (retryable) rather than `error`, and log only the
  domain and state — never the raw provider payload.
- **Denied access** — `AUTH_FAILED` is terminal and must not be retried; surface a generic
  authorization error without echoing tokens or provider details.
- **Timeout** — A single verification call that times out is retryable; the polling loop
  should continue until `maxAttempts` is exhausted, then return `Verification timeout`.
- **Retry** — `RATE_LIMITED` and `NETWORK_ERROR` are retryable with backoff; `pending` is
  retryable on the polling interval. Only `error` (with a concrete reason) is terminal.

**Example (edge-case-safe polling):**
```typescript
async function pollUntilVerified(domain: string, projectId: string) {
  const maxAttempts = 60;
  const intervalMs = 5000;

  for (let i = 0; i < maxAttempts; i++) {
    let result: DnsPropagationResult;
    try {
      result = await vercelDomainLifecycle.verifyDnsPropagation(domain, projectId);
    } catch {
      // Transient timeout/network failure — retry on next interval
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      continue;
    }

    if (result.verified) {
      return { success: true, result };
    }

    // Treat unknown/missing cert state as pending (retryable)
    const certState = result.certState ?? 'pending';
    if (certState === 'error') {
      return { success: false, error: result.reason ?? 'TLS provisioning failed' };
    }

    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }

  return { success: false, error: 'Verification timeout' };
}
```

### 3. REMOVE — Delete Domain and Clean Up Aliases

**Method:** `removeDomainWithCleanup(domain: string, projectId: string, deploymentIds?: string[])`

**Flow:**
1. Remove the domain from Vercel (best-effort; 404 treated as success)
2. Scan provided deployment IDs for aliases matching the domain
3. Count matching aliases for observability
4. Return structured result with cleanup status

**Partial Failure Handling:**

The service handles partial failures gracefully to prevent orphaned state:

```
Remove domain ──┬─→ FAIL → Return { success: false, partialFailureReason: "..." }
                │          (Alias cleanup not attempted)
                │
                └─→ SUCCESS → Clean up aliases
                               │
                               ├─→ ALL SUCCESS → Return { success: true, aliasesMatched: N }
                               │
                               └─→ SOME FAIL   → Return { 
                                                    success: true,
                                                    partialFailure: true,
                                                    partialFailureReason: "...",
                                                    aliasesMatched: N
                                                  }
```

**Result:**
```typescript
interface RemoveDomainResult {
  success: boolean;
  domain: string;
  aliasesMatched: number;
  partialFailure?: boolean;
  partialFailureReason?: string;
}
```

**Example:**
```typescript
const result = await vercelDomainLifecycle.removeDomainWithCleanup(
  'app.example.com',
  'prj_abc123',
  ['dpl_1', 'dpl_2', 'dpl_3']
);

if (result.success) {
  console.log(`Domain removed, ${result.aliasesMatched} matching aliases found`);
  
  if (result.partialFailure) {
    console.warn(`⚠️ Partial failure: ${result.partialFailureReason}`);
    // Log for retry or manual cleanup
  }
} else {
  console.error(`❌ Failed to remove domain: ${result.partialFailureReason}`);
}
```

## Error Handling

### Structured Error Codes

All Vercel API errors are mapped to structured codes:

| Code | Meaning | Retry? |
|------|---------|--------|
| `AUTH_FAILED` | Invalid or missing token | No |
| `RATE_LIMITED` | Rate limit exceeded | Yes (with backoff) |
| `NETWORK_ERROR` | Network timeout or connection failure | Yes |
| `DOMAIN_ALREADY_EXISTS` | Domain already registered | No |
| `DOMAIN_NOT_FOUND` | Domain doesn't exist (cleanup) | No (treated as success) |
| `UNKNOWN` | Unexpected error | Maybe |

### Circuit Breaker

All Vercel API calls go through a circuit breaker to prevent cascading failures:

**Configuration (env vars):**
```bash
VERCEL_CB_FAILURE_THRESHOLD=5      # Consecutive failures before opening
VERCEL_CB_RESET_TIMEOUT_MS=30000   # Cooldown period (30 seconds)
```

**States:**
- `CLOSED` — Normal operation
- `OPEN` — Fa

/* … truncated 9755 chars — edit only what you need near the top … */
