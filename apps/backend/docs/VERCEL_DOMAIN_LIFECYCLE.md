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

## Logging

- Never log domain verification tokens, API tokens, or full provider responses.
- Log the domain name and error code at most; redact anything else.

## Rollback

Domain attach/remove operations are reversible: removing a domain from the project restores the prior state. No data migration is required for duplicate-record handling.
