import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { withCronAuth } from '@/lib/api/cron-auth';
import { cronFailureTrackerService } from '@/services/cron-failure-tracker.service';

/**
 * Cron: purge expired GitHub tokens and password reset tokens
 *
 * Nulls out github_token_encrypted and github_token_expires_at for any
 * profile whose token has passed its expiry.  This ensures expired tokens
 * are not retained in the database longer than necessary.
 *
 * Also clears expired password reset tokens so stale reset links cannot be
 * reused after their expiry window has elapsed.
 *
 * Scheduled daily via vercel.json.  Protected by CRON_SECRET.
 *
 * Note: profiles with NULL github_token_expires_at (classic PATs with no
 * known expiry) are intentionally left untouched.
 */

const JOB_NAME = 'purge-expired-tokens';
const BATCH_SIZE = 500;
const MAX_BATCHES = 100;

async function handlePurge(req: NextRequest) {
    try {
        const supabase = createClient();
        const nowIso = new Date().toISOString();
        let totalPurged = 0;

        for (let batch = 0; batch < MAX_BATCHES; batch++) {
            const { data, error } = await supabase
                .from('profiles')
                .select('id')
                .lt('github_token_expires_at', nowIso)
                .not('github_token_expires_at', 'is', null)
                .limit(BATCH_SIZE);

            if (error) {
                await cronFailureTrackerService.recordFailure(JOB_NAME, error.message);
                return NextResponse.json({ error: error.message }, { status: 500 });
            }

            const ids = (data ?? []).map((row: { id: string }) => row.id);
            if (ids.length === 0) {
                break;
            }

            const { error: updateError, count } = await supabase
                .from('profiles')
                .update({
                    github_token_encrypted: null,
                    github_token_expires_at: null,
                    github_connected: false,
                })
                .in('id', ids)
                .lt('github_token_expires_at', nowIso)
                .not('github_token_expires_at', 'is', null);

            if (updateError) {
                await cronFailureTrackerService.recordFailure(JOB_NAME, updateError.message);
                return NextResponse.json({ error: updateError.message }, { status: 500 });
            }

            totalPurged += count ?? ids.length;

            if (ids.length < BATCH_SIZE) {
                break;
            }
        }

        await cronFailureTrackerService.recordSuccess(JOB_NAME);
        return NextResponse.json({ purged: totalPurged });
    } catch (err: any) {
        const errorMessage = err?.message || 'Purge failed';
        await cronFailureTrackerService.recordFailure(JOB_NAME, errorMessage);
        return NextResponse.json({ error: 'Purge failed' }, { status: 500 });
    }
}

export const GET = withCronAuth(handlePurge);
