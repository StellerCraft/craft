# Vercel Domain Lifecycle

This document describes how custom domains are attached to, verified on, and removed from Vercel, and how duplicate domain records are handled.

## Overview

Domain operations flow through the backend domain service, which wraps the Vercel Domains API. The service is responsible for:

- Validating domain input before any provider call.
- Attaching a domain to a project.
- Verifying ownership via DNS records.
- Removing a domain from a project.

## Duplicate domain records

A duplicate domain record occurs when a domain already exists on the Vercel account or project and an attach/verify operation is attempted again. The service must handle this deterministically instead of surfacing a raw provider error.

### Expected behavior

- **Idempotent attach**: If the domain is already attached to the same project, the operation succeeds without creating a second record.
- **Conflict on different project**: If the domain is attached to a different project, the request fails with a `409 Conflict` and a stable, user-safe error code (for example `DOMAIN_ALREADY_IN_USE`).
- **Malformed input**: Invalid domain names are rejected with `400 Bad Request` before any provider call.
- **Denied access**: Missing or insufficient authorization returns `403 Forbidden` without leaking provider details.
- **Timeout / retry**: Provider timeouts are mapped to `504 Gateway Timeout`. Retries are safe because attach and verify are idempotent; callers may retry with backoff.

### Error responses

Error responses must not include raw Vercel payloads, tokens, or internal identifiers. Return a stable error code and a short human-readable message only.

## HTTPS provisioning state

HTTPS provisioning is tracked per domain as a small, explicit state machine so that edge cases are handled deterministically rather than inferred from raw provider responses.

### States

- `pending`: The domain is attached and verification has been requested, but no certificate has been issued yet.
- `provisioning`: A certificate request is in flight with the provider.
- `active`: The certificate is issued and HTTPS is serving traffic.
- `failed`: Provisioning failed terminally (for example, DNS never resolved or the provider rejected the request).
- `unknown`: The provider returned an unrecognized or empty state; treated as non-terminal and retried.

### Edge case handling

- **Empty state**: An empty or missing provider state is normalized to `unknown`, never treated as `active`.
- **Malformed state**: Unrecognized provider values are normalized to `unknown` and logged with the domain name and error code only.
- **Denied access**: Authorization is checked before reading or mutating provisioning state; insufficient access returns `403 Forbidden` without exposing provider details.
- **Timeout**: Provider timeouts during provisioning are mapped to `504 Gateway Timeout` and leave the state unchanged so the operation can be retried.
- **Retry**: Transitions from `pending`, `provisioning`, and `unknown` are retryable and idempotent. `active` is terminal for provisioning; `failed` requires an explicit re-request rather than an automatic retry.
- **Success**: Only a confirmed provider certificate state transitions to `active`.

### Error responses

Provisioning errors follow the same contract as duplicate-record errors: a stable error code and a short human-readable message only, with no raw provider payloads, tokens, or internal identifiers.

## Logging

- Never log domain verification tokens, API tokens, or full provider responses.
- Log the domain name and error code at most; redact anything else.

## Rollback

Domain attach/remove operations are reversible: removing a domain from the project restores the prior state. No data migration is required for duplicate-record handling or HTTPS provisioning state normalization.

## DNS propagation verification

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
