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

async function handlePurge(req: NextRequest) {
    try {
        const supabase = createClient();
        const now = new Date().toISOString();

        const { error, count } = await supabase
            .from('profiles')
            .update({
                github_token_encrypted: null,
                github_token_expires_at: null,
                github_connected: false,
            })
            .lt('github_token_expires_at', now)
            .not('github_token_expires_at', 'is', null);

        if (error) {
            await cronFailureTrackerService.recordFailure(JOB_NAME, error.message);
            return NextResponse.json({ error: 'Failed to purge expired tokens' }, { status: 500 });
        }

        const { error: resetError, count: resetCount } = await supabase
            .from('password_reset_tokens')
            .delete()
            .lt('expires_at', now);

        if (resetError) {
            await cronFailureTrackerService.recordFailure(JOB_NAME, resetError.message);
            return NextResponse.json({ error: 'Failed to purge expired reset tokens' }, { status: 500 });
        }

        await cronFailureTrackerService.recordSuccess(JOB_NAME);
        return NextResponse.json({
            purged: count ?? 0,
            purgedResetTokens: resetCount ?? 0,
        });
    } catch (err: any) {
        const errorMessage = err?.message || 'Purge failed';
        await cronFailureTrackerService.recordFailure(JOB_NAME, errorMessage);
        return NextResponse.json({ error: 'Purge failed' }, { status: 500 });
    }
}

export const GET = withCronAuth(handlePurge);
