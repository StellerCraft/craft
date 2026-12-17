import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getRetentionPolicyWindows, readRetentionDays, validateRetentionWindows } from '@/lib/retention-policy';
import { cleanupService } from '@/services/cleanup.service';
import { createLogger, resolveCorrelationId, CORRELATION_ID_HEADER } from '@/lib/api/logger';
import { withCronAuth } from '@/lib/api/cron-auth';

/**
 * Cron: permanently purge tombstoned deployments past the retention window,
 * and remove orphaned Supabase Storage artifacts left by deployments that
 * failed before their artifact was registered.
 *
 * Soft-deleted (tombstoned) deployments are archived with a deleted_at timestamp.
 * After DEPLOYMENT_TOMBSTONE_RETENTION_DAYS (default: 30) they are permanently
 * removed by this job, along with their cascaded deployment_logs and
 * deployment_analytics rows.
 *
 * Orphaned artifacts are kept for a 24h debugging window and deleted in batches
 * of up to 100 per run (see CleanupService.purgeOrphanedArtifacts).
 *
 * Pass ?dryRun=true to preview the orphaned-artifact purge (candidate set,
 * zero deletions) for manual operator invocation — still protected by
 * CRON_SECRET like any other call to this route. Does not affect the
 * tombstoned-deployment purge above, which always runs for real.
 *
 * Scheduled daily via vercel.json.  Protected by CRON_SECRET via withCronAuth.
 */
const PURGE_BATCH_SIZE = 500;
const MAX_PURGE_BATCHES = 20;
const PURGE_TIMEOUT_MS = 25_000;

async function handlePurgeTombstonedDeployments(req: NextRequest) {

    const correlationId = resolveCorrelationId(req);
    const log = createLogger({ correlationId, service: 'purge-tombstoned-deployments-cron' });
    const headers = { [CORRELATION_ID_HEADER]: correlationId };

    const dryRun = req.nextUrl.searchParams.get('dryRun') === 'true';

    let retentionDays: number;
    try {
        retentionDays = readRetentionDays('tombstonedDeploymentPurge');
        validateRetentionWindows(getRetentionPolicyWindows());
    } catch (err: unknown) {
        log.error('Invalid retention policy configuration', err);
        return NextResponse.json(
            { error: 'Invalid retention policy configuration' },
            { status: 500, headers },
        );
    }

    let purged = 0;
    let timedOut = false;
    if (retentionDays > 0) {
        const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
        const supabase = createClient();
        const deadline = Date.now() + PURGE_TIMEOUT_MS;

        for (let batch = 0; batch < MAX_PURGE_BATCHES; batch++) {
            if (Date.now() >= deadline) {
                timedOut = true;
                break;
            }

            const { error, count } = await supabase
                .from('deployments')
                .delete({ count: 'exact' })
                .not('deleted_at', 'is', null)
                .lt('deleted_at', cutoff)
                .limit(PURGE_BATCH_SIZE);

            if (error) {
                log.error('Tombstone purge failed', error);
                return NextResponse.json(
                    { error: 'Tombstone purge failed', purged, timedOut },
                    { status: 500, headers },
                );
            }

            const deleted = count ?? 0;
            purged += deleted;

            // Fewer rows than the batch size means the backlog is drained.
            if (deleted < PURGE_BATCH_SIZE) {
                break;
            }
        }
    }

    // Remove orphaned storage artifacts (24h retention, 100/run batch limit).
    let orphanedArtifactsPurged = 0;
    try {
        const orphanResult = await cleanupService.purgeOrphanedArtifacts({ dryRun, correlationId });
        orphanedArtifactsPurged = orphanResult.recordsDeleted;
    } catch (err: unknown) {
        // Orphan cleanup failure should not fail the whole cron; log and continue.
        log.error('Orphaned artifact purge failed', err);
    }

    return NextResponse.json(
        {
            purged,
            orphanedArtifactsPurged,
            dryRun,
            retentionDisabled: retentionDays === 0,
            timedOut,
        },
        { headers },
    );
}

export const GET = withCronAuth(handlePurgeTombstonedDeployments);
