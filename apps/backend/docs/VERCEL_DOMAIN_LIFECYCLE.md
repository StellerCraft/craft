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
