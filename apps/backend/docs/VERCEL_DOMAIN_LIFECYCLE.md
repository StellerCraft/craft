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
