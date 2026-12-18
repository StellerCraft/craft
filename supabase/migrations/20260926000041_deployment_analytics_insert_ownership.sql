-- ============================================================
-- Migration 041: Scope deployment_analytics INSERT to deployment owner
-- ============================================================
-- Migration 002 created "System can insert analytics" with
-- WITH CHECK (true). Any anon or authenticated caller could insert a
-- metric row for ANY deployment_id, polluting another tenant's
-- analytics and summaries.
--
-- The policy is replaced with an ownership check that mirrors the
-- SELECT policy. Writes that are system-generated (uptime checks run
-- from cron without a user session) must use the service_role key,
-- which bypasses RLS by design.
-- ============================================================

DROP POLICY IF EXISTS "System can insert analytics" ON deployment_analytics;

CREATE POLICY "Users can insert analytics for own deployments" ON deployment_analytics
    FOR INSERT WITH CHECK (
        deployment_id IN (
            SELECT id FROM deployments WHERE user_id = auth.uid()
        )
    );

-- rollback: DROP POLICY IF EXISTS "Users can insert analytics for own deployments" ON deployment_analytics;
-- rollback: CREATE POLICY "System can insert analytics" ON deployment_analytics FOR INSERT WITH CHECK (true);
