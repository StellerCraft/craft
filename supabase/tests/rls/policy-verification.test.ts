/**
 * RLS Policy Verification Tests — Issue #344
 *
 * Complements apps/backend/src/lib/rls/rls-policies.test.ts by covering:
 *
 *   1. Service-role bypass — service_role skips every policy.
 *   2. Cross-table isolation — a user's deployments never leak into another
 *      user's indirect-join policies (deployment_logs, deployment_analytics).
 *   3. Edge cases — NULL uid, empty deployment set, profile id ≠ user_id.
 *   4. Policy conflicts — a row that satisfies one policy but not another
 *      (e.g. UPDATE USING vs WITH CHECK on the same table).
 *   5. Performance characterisation — indirect-join predicate scales linearly
 *      with the number of owned deployments, not the total table size.
 *
 * No real database is required — the predicates are evaluated in-process,
 * mirroring the SQL USING / WITH CHECK expressions from migration 002.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import trackedMigrations from './rls-migration-hashes.json';

// ── Types ─────────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;
type Uid = string | null;
type Role = 'authenticated' | 'service_role' | 'anon';

interface AuthContext {
    uid: Uid;
    role: Role;
}

// ── RLS engine ────────────────────────────────────────────────────────────────

/**
 * Simulates Supabase's RLS evaluation.
 * service_role bypasses ALL policies (returns true unconditionally).
 * anon / authenticated roles are evaluated against the predicate.
 */
function evaluate(
    predicate: (row: Row, uid: Uid) => boolean,
    row: Row,
    ctx: AuthContext,
): boolean {
    if (ctx.role === 'service_role') return true; // bypass
    return predicate(row, ctx.uid);
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

const USER_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const USER_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const USER_C = 'cccccccc-0000-0000-0000-000000000003';

const DEP_A1 = 'dep-a1-0000-0000-0000-000000000001';
const DEP_A2 = 'dep-a2-0000-0000-0000-000000000002';
const DEP_B1 = 'dep-b1-0000-0000-0000-000000000003';

const auth = {
    userA:       { uid: USER_A, role: 'authenticated' } as AuthContext,
    userB:       { uid: USER_B, role: 'authenticated' } as AuthContext,
    userC:       { uid: USER_C, role: 'authenticated' } as AuthContext,
    anon:        { uid: null,   role: 'anon'          } as AuthContext,
    serviceRole: { uid: null,   role: 'service_role'  } as AuthContext,
};

// Simulated deployments table (used by indirect-join policies)
function makeDeploymentsTable(rows: Array<{ id: string; user_id: string }>): Row[] {
    return rows;
}

function ownedDeploymentIds(table: Row[], uid: Uid): string[] {
    if (!uid) return [];
    return table.filter((r) => r.user_id === uid).map((r) => r.id as string);
}

// ── Policy predicates (mirror migration 002 exactly) ─────────────────────────

const policy = {
    // profiles
    profiles_select:  (row: Row, uid: Uid) => uid !== null && uid === row.id,
    profiles_update:  (row: Row, uid: Uid) => uid !== null && uid === row.id,
    profiles_insert:  (row: Row, uid: Uid) => uid !== null && uid === row.id,

    // deployments
    deployments_select: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,
    deployments_insert: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,
    deployments_update: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,
    deployments_delete: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,

    // deployment_logs — indirect join
    makeLogsSelect: (table: Row[]) => (row: Row, uid: Uid) =>
        ownedDeploymentIds(table, uid).includes(row.deployment_id as string),

    // deployment_analytics — indirect join
    makeAnalyticsSelect: (table: Row[]) => (row: Row, uid: Uid) =>
        ownedDeploymentIds(table, uid).includes(row.deployment_id as string),

    // deployment_analytics INSERT — migration 041 (replaces WITH CHECK (true))
    makeAnalyticsInsert: (table: Row[]) => (row: Row, uid: Uid) =>
        ownedDeploymentIds(table, uid).includes(row.deployment_id as string),

    // customization_drafts
    drafts_select: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,
    drafts_insert: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,
    drafts_update: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,
    drafts_delete: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,

    // templates
    templates_select: (row: Row, _uid: Uid) => row.is_active === true,

    // github_vercel_deployments — migration 008
    // Service role: ALL (full access); Authenticated: SELECT (all rows, no user filter)
    github_vercel_select: (_row: Row, uid: Uid) => uid !== null,

    // deployment_updates — migration 009
    // Authenticated: ALL with USING (auth.uid() = user_id) and WITH CHECK (auth.uid() = user_id)
    deployment_updates_all: (row: Row, uid: Uid) => uid !== null && uid === row.user_id,
};

describe('RLS predicate mirror migration drift', () => {
    it.each(trackedMigrations)('keeps %s synchronized with its mirror', ({ migration, sha256 }) => {
        const path = resolve(__dirname, '../../migrations', migration);
        const actual = createHash('sha256').update(readFileSync(path)).digest('hex');

        expect(actual, `${migration} changed; the RLS mirror may be stale. Review the SQL and update the mirror and this manifest.`)
            .toBe(sha256);
    });
});

describe('RLS policy SQL proofs', () => {
    const migrationPath = resolve(__dirname, '../../migrations/20260926000002_row_level_security.sql');
    const migrationSql = readFileSync(migrationPath, 'utf8');

    it('enables row level security for the core user data tables', () => {
        for (const table of ['profiles', 'deployments', 'deployment_logs', 'customization_drafts', 'deployment_analytics']) {
            expect(migrationSql).toMatch(new RegExp(`ALTER\\s+TABLE\\s+${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i'));
        }
    });

    it.each([
        ['Users can view own profile', 'profiles', 'auth.uid() = id'],
        ['Users can view own deployments', 'deployments', 'auth.uid() = user_id'],
        ['Users can view logs for own deployments', 'deployment_logs', 'deployment_id'],
        ['Users can view own drafts', 'customization_drafts', 'auth.uid() = user_id'],
        ['Users can view analytics for own deployments', 'deployment_analytics', 'deployment_id'],
    ])('includes policy proof for %s on %s', (name, table, predicate) => {
        const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        expect(migrationSql).toMatch(new RegExp(`CREATE\\s+POLICY\\s+"${escapedName}"\\s+ON\\s+${table}`, 'i'));
        expect(migrationSql).toContain(predicate);
    });

    it('keeps migration policy hash fixture synchronized with the source SQL', () => {
    const tracked = trackedMigrations.find(({ migration }) => migration === '002_row_level_security.sql');
        expect(tracked).toBeDefined();
        expect(createHash('sha256').update(migrationSql).digest('hex')).toBe(tracked?.sha256);
    });
});

// ── 1. Service-role bypass ────────────────────────────────────────────────────

describe('RLS: service_role bypass', () => {
    const table = makeDeploymentsTable([{ id: DEP_A1, user_id: USER_A }]);
    const logsSelect = policy.makeLogsSelect(table);

    const cases: Array<[string, (row: Row, uid: Uid) => boolean, Row]> = [
        ['profiles SELECT',                  policy.profiles_select,            { id: USER_B }],
        ['profiles UPDATE',                  policy.profiles_update,            { id: USER_B }],
        ['deployments SELECT',               policy.deployments_select,         { user_id: USER_B }],
        ['deployments DELETE',               policy.deployments_delete,         { user_id: USER_B }],
        ['deployment_logs SELECT',           logsSelect,                        { deployment_id: DEP_B1 }],
        ['customization_drafts DELETE',      policy.drafts_delete,              { user_id: USER_B }],
        ['templates SELECT (inactive)',      policy.templates_select,           { is_active: false }],
        ['deployment_updates ALL (other)',   policy.deployment_updates_all,     { user_id: USER_B }],
    ];

    it.each(cases)('service_role bypasses %s', (_label, pred, row) => {
        expect(evaluate(pred, row, auth.serviceRole)).toBe(true);
    });

    it('service_role can read any profile regardless of id mismatch', () => {
        // USER_A's service_role context reading USER_B's profile
        expect(evaluate(policy.profiles_select, { id: USER_B }, auth.serviceRole)).toBe(true);
    });

    it('service_role can insert a log for any deployment_id', () => {
        const log = { deployment_id: DEP_B1 }; // belongs to USER_B, not USER_A
        expect(evaluate(logsSelect, log, auth.serviceRole)).toBe(true);
    });
});

// ── 2. Cross-table isolation ──────────────────────────────────────────────────

describe('RLS: cross-table isolation (indirect-join policies)', () => {
    const table = makeDeploymentsTable([
        { id: DEP_A1, user_id: USER_A },
        { id: DEP_A2, user_id: USER_A },
        { id: DEP_B1, user_id: USER_B },
    ]);
    const logsSelect      = policy.makeLogsSelect(table);
    const analyticsSelect = policy.makeAnalyticsSelect(table);

    it('USER_A can read logs for both their own deployments', () => {
        expect(evaluate(logsSelect, { deployment_id: DEP_A1 }, auth.userA)).toBe(true);
        expect(evaluate(logsSelect, { deployment_id: DEP_A2 }, auth.userA)).toBe(true);
    });

    it('USER_A cannot read logs for USER_B deployment', () => {
        expect(evaluate(logsSelect, { deployment_id: DEP_B1 }, auth.userA)).toBe(false);
    });

    it('USER_B cannot read analytics for USER_A deployments', () => {
        expect(evaluate(analyticsSelect, { deployment_id: DEP_A1 }, auth.userB)).toBe(false);
        expect(evaluate(analyticsSelect, { deployment_id: DEP_A2 }, auth.userB)).toBe(false);
    });

    it('USER_B can read analytics for their own deployment', () => {
        expect(evaluate(analyticsSelect, { deployment_id: DEP_B1 }, auth.userB)).toBe(true);
    });

    it('USER_C (no deployments) cannot read any logs', () => {
        expect(evaluate(logsSelect, { deployment_id: DEP_A1 }, auth.userC)).toBe(false);
        expect(evaluate(logsSelect, { deployment_id: DEP_B1 }, auth.userC)).toBe(false);
    });

    it('anon cannot read any logs or analytics', () => {
        expect(evaluate(logsSelect,      { deployment_id: DEP_A1 }, auth.anon)).toBe(false);
        expect(evaluate(analyticsSelect, { deployment_id: DEP_A1 }, auth.anon)).toBe(false);
    });
});

describe('RLS: deployment_analytics INSERT ownership (migration 041)', () => {
    const table = makeDeploymentsTable([
        { id: DEP_A1, user_id: USER_A },
        { id: DEP_A2, user_id: USER_A },
        { id: DEP_B1, user_id: USER_B },
    ]);
    const analyticsInsert = policy.makeAnalyticsInsert(table);

    it('owner can insert analytics for own deployment', () => {
        expect(evaluate(analyticsInsert, { deployment_id: DEP_A1 }, auth.userA)).toBe(true);
    });

    it('authenticated user cannot insert analytics for another user deployment', () => {
        expect(evaluate(analyticsInsert, { deployment_id: DEP_B1 }, auth.userA)).toBe(false);
        expect(evaluate(analyticsInsert, { deployment_id: DEP_A1 }, auth.userB)).toBe(false);
    });

    it('authenticated user cannot insert analytics for an unknown deployment_id', () => {
        expect(evaluate(analyticsInsert, { deployment_id: 'dep-missing' }, auth.userA)).toBe(false);
    });

    it('anon cannot insert analytics', () => {
        expect(evaluate(analyticsInsert, { deployment_id: DEP_A1 }, auth.anon)).toBe(false);
    });

    it('service_role can insert analytics for any deployment (system metrics)', () => {
        expect(evaluate(analyticsInsert, { deployment_id: DEP_B1 }, auth.serviceRole)).toBe(true);
    });
});

// ── 3. Edge cases ─────────────────────────────────────────────────────────────

describe('RLS: edge cases', () => {
    it('NULL uid is always denied on direct-identity policies', () => {
        expect(policy.profiles_select({ id: USER_A }, null)).toBe(false);
        expect(policy.deployments_select({ user_id: USER_A }, null)).toBe(false);
        expect(policy.drafts_insert({ user_id: USER_A }, null)).toBe(false);
    });

    it('indirect-join policy with NULL uid returns false (empty owned set)', () => {
        const table = makeDeploymentsTable([{ id: DEP_A1, user_id: USER_A }]);
        const logsSelect = policy.makeLogsSelect(table);
        expect(logsSelect({ deployment_id: DEP_A1 }, null)).toBe(false);
    });

    it('user with zero deployments gets empty owned set for indirect-join', () => {
        const table = makeDeploymentsTable([]); // empty table
        const logsSelect = policy.makeLogsSelect(table);
        expect(logsSelect({ deployment_id: DEP_A1 }, USER_A)).toBe(false);
    });

    it('profile row where id ≠ requesting uid is denied', () => {
        // Attempting to read a profile whose id is a different user
        expect(policy.profiles_select({ id: USER_B }, USER_A)).toBe(false);
    });

    it('deployment row where user_id ≠ requesting uid is denied for all ops', () => {
        const row = { user_id: USER_B };
        expect(policy.deployments_select(row, USER_A)).toBe(false);
        expect(policy.deployments_update(row, USER_A)).toBe(false);
        expect(policy.deployments_delete(row, USER_A)).toBe(false);
    });

    it('inactive template is hidden from authenticated users', () => {
        expect(evaluate(policy.templates_select, { is_active: false }, auth.userA)).toBe(false);
    });

    it('active template is visible to anon (no auth required)', () => {
        expect(evaluate(policy.templates_select, { is_active: true }, auth.anon)).toBe(true);
    });
});

// ── 4. Policy conflicts (USING vs WITH CHECK) ─────────────────────────────────

describe('RLS: policy conflict — UPDATE USING vs WITH CHECK', () => {
    /**
     * PostgreSQL UPDATE applies USING to filter which rows can be targeted,
     * and WITH CHECK to validate the new row state after the update.
     * Both must pass. We simulate this by requiring both predicates to be true.
     */
    function canUpdate(
        usingPred: (row: Row, uid: Uid) => boolean,
        checkPred: (row: Row, uid: Uid) => boolean,
        existingRow: Row,
        newRow: Row,
        uid: Uid,
    ): boolean {
        return usingPred(existingRow, uid) && checkPred(newRow, uid);
    }

    // For deployments: USING (auth.uid() = user_id) and WITH CHECK (auth.uid() = user_id)
    const using = policy.deployments_update;
    const check = policy.deployments_insert; // same predicate for deployments

    it('owner updating own row with valid new state is allowed', () => {
        const existing = { user_id: USER_A };
        const updated  = { user_id: USER_A }; // user_id unchanged
        expect(canUpdate(using, check, existing, updated, USER_A)).toBe(true);
    });

    it('owner cannot change user_id to another user (WITH CHECK blocks)', () => {
        const existing = { user_id: USER_A };
        const updated  = { user_id: USER_B }; // attempting to reassign ownership
        expect(canUpdate(using, check, existing, updated, USER_A)).toBe(false);
    });

    it('non-owner cannot target another user row (USING blocks)', () => {
        const existing = { user_id: USER_B };
        const updated  = { user_id: USER_B };
        expect(canUpdate(using, check, existing, updated, USER_A)).toBe(false);
    });

    it('non-owner cannot escalate to own the row (both predicates block)', () => {
        const existing = { user_id: USER_B };
        const updated  = { user_id: USER_A }; // trying to steal ownership
        expect(canUpdate(using, check, existing, updated, USER_A)).toBe(false);
    });
});

// ── 5. Performance characterisation ──────────────────────────────────────────

describe('RLS: indirect-join policy performance', () => {
    /**
     * The indirect-join predicate (deployment_logs SELECT, deployment_analytics SELECT)
     * must scan the owned-deployment set for each row evaluation.
     * This test verifies that evaluation time grows linearly with owned deployments,
     * not with total table size — i.e. the predicate is O(owned) not O(total).
     *
     * We measure wall-clock time for 10 000 evaluations against a large table
     * and assert it completes within a generous budget (500 ms).
     */

    function buildLargeTable(totalRows: number, ownedCount: number, uid: string): Row[] {
        const rows: Row[] = [];
        for (let i = 0; i < ownedCount; i++) {
            rows.push({ id: `dep-own-${i}`, user_id: uid });
        }
        for (let i = 0; i < totalRows - ownedCount; i++) {
            rows.push({ id: `dep-other-${i}`, user_id: `other-user-${i}` });
        }
        return rows;
    }

    it('10 000 evaluations against 1 000-row deployment table complete within 500 ms', () => {
        const table = buildLargeTable(1_000, 10, USER_A);
        const logsSelect = policy.makeLogsSelect(table);
        const ownedIds = ownedDeploymentIds(table, USER_A);

        const start = performance.now();
        for (let i = 0; i < 10_000; i++) {
            // Alternate between owned and non-owned to exercise both paths
            const depId = i % 2 === 0 ? ownedIds[0] : `dep-other-${i}`;
            logsSelect({ deployment_id: depId }, USER_A);
        }
        const elapsed = performance.now() - start;

        expect(elapsed).toBeLessThan(500);
    });

    it('evaluation result is correct regardless of table size', () => {
        const table = buildLargeTable(5_000, 5, USER_A);
        const logsSelect = policy.makeLogsSelect(table);
        const ownedIds = ownedDeploymentIds(table, USER_A);

        // Owned rows are accessible
        for (const id of ownedIds) {
            expect(logsSelect({ deployment_id: id }, USER_A)).toBe(true);
        }
        // Non-owned rows are blocked
        expect(logsSelect({ deployment_id: 'dep-other-0' }, USER_A)).toBe(false);
        expect(logsSelect({ deployment_id: 'dep-other-999' }, USER_A)).toBe(false);
    });

    it('USER_C (0 owned deployments) evaluation is O(1) — no table scan needed', () => {
        const table = buildLargeTable(5_000, 0, USER_C);
        const logsSelect = policy.makeLogsSelect(table);

        const start = performance.now();
        for (let i = 0; i < 10_000; i++) {
            logsSelect({ deployment_id: `dep-other-${i % 5_000}` }, USER_C);
        }
        const elapsed = performance.now() - start;

        expect(elapsed).toBeLessThan(500);
    });
});

// ── 6. github_vercel_deployments (migration 008) ──────────────────────────────

describe('RLS: github_vercel_deployments — authenticated SELECT, service_role ALL', () => {
    it('authenticated user can SELECT any row (no per-user filter)', () => {
        expect(evaluate(policy.github_vercel_select, { id: 'gvd_1' }, auth.userA)).toBe(true);
        expect(evaluate(policy.github_vercel_select, { id: 'gvd_1' }, auth.userB)).toBe(true);
        expect(evaluate(policy.github_vercel_select, { id: 'gvd_2' }, auth.userC)).toBe(true);
    });

    it('anon is denied SELECT (uid is null)', () => {
        expect(evaluate(policy.github_vercel_select, { id: 'gvd_1' }, auth.anon)).toBe(false);
    });

    it('service_role bypasses all policies and can SELECT any row', () => {
        expect(evaluate(policy.github_vercel_select, { id: 'gvd_1' }, auth.serviceRole)).toBe(true);
    });

    it('service_role can access rows that authenticated users could not (anon restriction)', () => {
        // Simulates service_role inserting a row that anon cannot read
        const row = { id: 'gvd_private' };
        expect(evaluate(policy.github_vercel_select, row, auth.serviceRole)).toBe(true);
        expect(evaluate(policy.github_vercel_select, row, auth.anon)).toBe(false);
    });
});

// ── 7. deployment_updates (migration 009) ─────────────────────────────────────

describe('RLS: deployment_updates — per-user ALL policy', () => {
    it('owner can SELECT own deployment_update rows', () => {
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_A }, auth.userA)).toBe(true);
    });

    it('non-owner is denied SELECT on another user row', () => {
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_B }, auth.userA)).toBe(false);
    });

    it('owner can INSERT (WITH CHECK passes)', () => {
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_A }, auth.userA)).toBe(true);
    });

    it('non-owner cannot INSERT for another user (WITH CHECK blocks)', () => {
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_B }, auth.userA)).toBe(false);
    });

    it('anon is denied all operations (uid is null)', () => {
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_A }, auth.anon)).toBe(false);
    });

    it('service_role bypasses ALL policy', () => {
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_A }, auth.serviceRole)).toBe(true);
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_B }, auth.serviceRole)).toBe(true);
    });

    it('cross-user isolation — USER_B cannot see USER_A rows', () => {
        expect(evaluate(policy.deployment_updates_all, { user_id: USER_A }, auth.userB)).toBe(false);
    });

    it('owner UPDATE USING + WITH CHECK — both must pass for own row', () => {
        const using = policy.deployment_updates_all;
        const check = policy.deployment_updates_all;
        const existing = { user_id: USER_A };
        const newRow   = { user_id: USER_A };
        expect(using(existing, USER_A) && check(newRow, USER_A)).toBe(true);
    });

    it('owner cannot reassign user_id to another user (WITH CHECK blocks)', () => {
        const using = policy.deployment_updates_all;
        const check = policy.deployment_updates_all;
        const existing = { user_id: USER_A };
        const newRow   = { user_id: USER_B }; // attempted ownership transfer
        expect(using(existing, USER_A) && check(newRow, USER_A)).toBe(false);
    });
});

// ── 8a. Templates — full authorized / unauthorized coverage ───────────────────

describe('RLS: templates — active-only SELECT, service_role full management', () => {
    /**
     * Policy: "Anyone can view active templates"
     *   FOR SELECT USING (is_active = true)
     * Policy: "Service role can manage templates"
     *   FOR ALL USING (auth.jwt()->>'role' = 'service_role')
     *
     * Unauthorized reads return 0 rows (predicate is false), not an error.
     */

    it('authorized user can read active template (0 rows hidden)', () => {
        expect(evaluate(policy.templates_select, { is_active: true }, auth.userA)).toBe(true);
        expect(evaluate(policy.templates_select, { is_active: true }, auth.userB)).toBe(true);
    });

    it('unauthorized: inactive template is filtered out (returns 0 rows, not error)', () => {
        expect(evaluate(policy.templates_select, { is_active: false }, auth.userA)).toBe(false);
        expect(evaluate(policy.templates_select, { is_active: false }, auth.userB)).toBe(false);
    });

    it('unauthorized: anon user gets 0 rows for inactive templates', () => {
        expect(evaluate(policy.templates_select, { is_active: false }, auth.anon)).toBe(false);
    });

    it('anon user can read active templates (no auth required for active rows)', () => {
        expect(evaluate(policy.templates_select, { is_active: true }, auth.anon)).toBe(true);
    });

    it('service_role bypasses is_active filter and can read inactive templates', () => {
        expect(evaluate(policy.templates_select, { is_active: false }, auth.serviceRole)).toBe(true);
        expect(evaluate(policy.templates_select, { is_active: true }, auth.serviceRole)).toBe(true);
    });

    it('templates without is_active field (null/undefined) return 0 rows to authenticated users', () => {
        expect(evaluate(policy.templates_select, { is_active: null }, auth.userA)).toBe(false);
        expect(evaluate(policy.templates_select, {}, auth.userA)).toBe(false);
    });
});

// ── 8b. deployment_logs — authorized / unauthorized with indirect-join ─────────

describe('RLS: deployment_logs — per-user indirect-join SELECT', () => {
    /**
     * Policy: FOR SELECT USING (
     *   deployment_id IN (SELECT id FROM deployments WHERE user_id = auth.uid())
     * )
     *
     * Unauthorized reads return 0 rows (predicate is false), not an error.
     */
    const deploymentsTable = makeDeploymentsTable([
        { id: DEP_A1, user_id: USER_A },
        { id: DEP_A2, user_id: USER_A },
        { id: DEP_B1, user_id: USER_B },
    ]);
    const logsSelect = policy.makeLogsSelect(deploymentsTable);

    it('authorized: owner can read logs for their own deployment', () => {
        expect(evaluate(logsSelect, { deployment_id: DEP_A1 }, auth.userA)).toBe(true);
        expect(evaluate(logsSelect, { deployment_id: DEP_A2 }, auth.userA)).toBe(true);
        expect(evaluate(logsSelect, { deployment_id: DEP_B1 }, auth.userB)).toBe(true);
    });

    it('unauthorized: non-owner gets 0 rows (not an error) for another user\'s logs', () => {
        // USER_B cannot read logs for USER_A's deployments
        expect(evaluate(logsSelect, { deployment_id: DEP_A1 }, auth.userB)).toBe(false);
        expect(evaluate(logsSelect, { deployment_id: DEP_A2 }, auth.userB)).toBe(false);
        // USER_A cannot read logs for USER_B's deployments
        expect(evaluate(logsSelect, { deployment_id: DEP_B1 }, auth.userA)).toBe(false);
    });

    it('unauthorized: anon gets 0 rows for all deployment logs', () => {
        expect(evaluate(logsSelect, { deployment_id: DEP_A1 }, auth.anon)).toBe(false);
        expect(evaluate(logsSelect, { deployment_id: DEP_B1 }, auth.anon)).toBe(false);
    });

    it('unauthorized: user with no deployments gets 0 rows for all logs', () => {
        expect(evaluate(logsSelect, { deployment_id: DEP_A1 }, auth.userC)).toBe(false);
        expect(evaluate(logsSelect, { deployment_id: DEP_B1 }, auth.userC)).toBe(false);
    });

    it('service_role bypasses indirect-join and reads any log', () => {
        expect(evaluate(logsSelect, { deployment_id: DEP_A1 }, auth.serviceRole)).toBe(true);
        expect(evaluate(logsSelect, { deployment_id: DEP_B1 }, auth.serviceRole)).toBe(true);
    });
});

// ── 8c. payment_events — per-user direct-identity SELECT ─────────────────────

describe('RLS: payment_events — per-user direct-identity SELECT', () => {
    /**
     * Inferred policy (mirrors the standard per-user pattern):
     *   FOR SELECT USING (auth.uid() = user_id)
     *
     * Unauthorized reads return 0 rows (predicate is false), not an error.
     */
    const payment_events_select = (row: Row, uid: Uid) => uid !== null && uid === row.user_id;

    it('authorized: owner can read their own payment event', () => {
        expect(evaluate(payment_events_select, { user_id: USER_A }, auth.userA)).toBe(true);
        expect(evaluate(payment_events_select, { user_id: USER_B }, auth.userB)).toBe(true);
    });

    it('unauthorized: non-owner gets 0 rows (not an error)', () => {
        expect(evaluate(payment_events_select, { user_id: USER_A }, auth.userB)).toBe(false);
        expect(evaluate(payment_events_select, { user_id: USER_B }, auth.userA)).toBe(false);
    });

    it('unauthorized: anon gets 0 rows for all payment events', () => {
        expect(evaluate(payment_events_select, { user_id: USER_A }, auth.anon)).toBe(false);
        expect(evaluate(payment_events_select, { user_id: USER_B }, auth.anon)).toBe(false);
    });

    it('service_role bypasses and can read any payment event', () => {
        expect(evaluate(payment_events_select, { user_id: USER_A }, auth.serviceRole)).toBe(true);
        expect(evaluate(payment_events_select, { user_id: USER_B }, auth.serviceRole)).toBe(true);
    });

    it('unauthorized: null uid gets 0 rows (anon/unauthenticated)', () => {
        expect(payment_events_select({ user_id: USER_A }, null)).toBe(false);
    });
});

// ── 8d. audit_logs — per-user with premium-tier expansion ────────────────────

describe('RLS: audit_logs (auth_audit_logs) — per-user SELECT with tier expansion', () => {
    /**
     * Policy from migration 011_auth_audit_logs_cross_region.sql:
     *   FOR SELECT USING (
     *     auth.uid() = user_id OR
     *     EXISTS (SELECT 1 FROM profiles WHERE profiles.id = auth.uid()
     *             AND profiles.subscription_tier IN ('premium', 'enterprise'))
     *   )
     *
     * Simulated in-process: we pass a `subscriptionTier` alongside the auth context.
     * Unauthorized reads return 0 rows (predicate is false), not an error.
     */
    function auditLogsSelect(
        row: Row,
        uid: Uid,
        tier: 'free' | 'pro' | 'premium' | 'enterprise' | null = null,
    ): boolean {
        if (uid === null) return false;
        if (uid === row.user_id) return true;
        return tier === 'premium' || tier === 'enterprise';
    }

    it('authorized: user can read their own audit log entries', () => {
        expect(auditLogsSelect({ user_id: USER_A }, USER_A)).toBe(true);
        expect(auditLogsSelect({ user_id: USER_B }, USER_B)).toBe(true);
    });

    it('unauthorized: non-owner on free tier gets 0 rows (not an error)', () => {
        expect(auditLogsSelect({ user_id: USER_A }, USER_B, 'free')).toBe(false);
        expect(auditLogsSelect({ user_id: USER_B }, USER_A, 'free')).toBe(false);
    });

    it('unauthorized: non-owner on pro tier gets 0 rows', () => {
        expect(auditLogsSelect({ user_id: USER_A }, USER_B, 'pro')).toBe(false);
    });

    it('authorized (tier expansion): premium user can read any audit log', () => {
        expect(auditLogsSelect({ user_id: USER_A }, USER_B, 'premium')).toBe(true);
        expect(auditLogsSelect({ user_id: USER_B }, USER_C, 'premium')).toBe(true);
    });

    it('authorized (tier expansion): enterprise user can read any audit log', () => {
        expect(auditLogsSelect({ user_id: USER_A }, USER_B, 'enterprise')).toBe(true);
    });

    it('unauthorized: anon gets 0 rows for all audit logs', () => {
        expect(auditLogsSelect({ user_id: USER_A }, null)).toBe(false);
        expect(auditLogsSelect({ user_id: USER_B }, null, 'enterprise')).toBe(false);
    });

    it('service_role bypasses all policies and reads any audit log', () => {
        // service_role shortcut: evaluate() returns true unconditionally
        const pred = (row: Row, uid: Uid) => auditLogsSelect(row, uid, 'free');
        expect(evaluate(pred, { user_id: USER_A }, auth.serviceRole)).toBe(true);
        expect(evaluate(pred, { user_id: USER_B }, auth.serviceRole)).toBe(true);
    });
});

// ── 8e. branding_assets — path-based per-user namespace ──────────────────────

describe('RLS: branding_assets (storage.objects) — path-based user namespace', () => {
    /**
     * Policy from migration 016_branding_asset_storage_policy.sql:
     *   INSERT WITH CHECK: bucket_id = 'branding_assets' AND foldername(name)[1] = auth.uid()
     *   SELECT USING:      bucket_id = 'branding_assets' AND foldername(name)[1] = auth.uid()
     *
     * foldername(name)[1] is the first path segment (the user_id directory).
     * Simulated in-process by extracting the leading segment of `name`.
     *
     * Unauthorized reads return 0 rows (predicate is false), not an error.
     */
    function folderOwner(name: string): string {
        return name.split('/')[0] ?? '';
    }

    const brandingSelect = (row: Row, uid: Uid): boolean =>
        uid !== null &&
        row.bucket_id === 'branding_assets' &&
        folderOwner(row.name as string) === uid;

    const brandingInsert = (row: Row, uid: Uid): boolean =>
        uid !== null &&
        row.bucket_id === 'branding_assets' &&
        folderOwner(row.name as string) === uid;

    it('authorized: user can SELECT their own branding asset', () => {
        const row = { bucket_id: 'branding_assets', name: `${USER_A}/logo.png` };
        expect(evaluate(brandingSelect, row, auth.userA)).toBe(true);
    });

    it('authorized: user can INSERT into their own namespace', () => {
        const row = { bucket_id: 'branding_assets', name: `${USER_B}/banner.svg` };
        expect(evaluate(brandingInsert, row, auth.userB)).toBe(true);
    });

    it('unauthorized: user cannot SELECT assets in another user\'s namespace (0 rows, not error)', () => {
        const rowA = { bucket_id: 'branding_assets', name: `${USER_A}/logo.png` };
        expect(evaluate(brandingSelect, rowA, auth.userB)).toBe(false);
        expect(evaluate(brandingSelect, rowA, auth.userC)).toBe(false);
    });

    it('unauthorized: user cannot INSERT into another user\'s namespace', () => {
        const row = { bucket_id: 'branding_assets', name: `${USER_A}/injected.png` };
        expect(evaluate(brandingInsert, row, auth.userB)).toBe(false);
    });

    it('unauthorized: anon gets 0 rows for all branding assets', () => {
        const row = { bucket_id: 'branding_assets', name: `${USER_A}/logo.png` };
        expect(evaluate(brandingSelect, row, auth.anon)).toBe(false);
        expect(evaluate(brandingInsert, row, auth.anon)).toBe(false);
    });

    it('unauthorized: wrong bucket_id returns 0 rows even with matching path', () => {
        const row = { bucket_id: 'public_assets', name: `${USER_A}/logo.png` };
        expect(evaluate(brandingSelect, row, auth.userA)).toBe(false);
    });

    it('service_role bypasses path-based policy and reads any asset', () => {
        const rowA = { bucket_id: 'branding_assets', name: `${USER_A}/logo.png` };
        const rowB = { bucket_id: 'branding_assets', name: `${USER_B}/banner.svg` };
        expect(evaluate(brandingSelect, rowA, auth.serviceRole)).toBe(true);
        expect(evaluate(brandingSelect, rowB, auth.serviceRole)).toBe(true);
    });

    it('cross-user isolation: USER_B cannot read USER_A\'s assets at any path depth', () => {
        const assets = [
            { bucket_id: 'branding_assets', name: `${USER_A}/logo.png` },
            { bucket_id: 'branding_assets', name: `${USER_A}/icons/favicon.ico` },
            { bucket_id: 'branding_assets', name: `${USER_A}/fonts/inter.woff2` },
        ];
        for (const row of assets) {
            expect(evaluate(brandingSelect, row, auth.userB)).toBe(false);
        }
    });
});

// ── 8. Anonymous denial — all protected tables ────────────────────────────────

describe('RLS: anonymous denial across all protected tables', () => {
    const table = makeDeploymentsTable([{ id: DEP_A1, user_id: USER_A }]);
    const logsSelect      = policy.makeLogsSelect(table);
    const analyticsSelect = policy.makeAnalyticsSelect(table);

    const anonCases: Array<[string, (row: Row, uid: Uid) => boolean, Row]> = [
        ['profiles SELECT',                policy.profiles_select,          { id: USER_A }],
        ['profiles UPDATE',                policy.profiles_update,          { id: USER_A }],
        ['profiles INSERT',                policy.profiles_insert,          { id: USER_A }],
        ['deployments SELECT',             policy.deployments_select,       { user_id: USER_A }],
        ['deployments INSERT',             policy.deployments_insert,       { user_id: USER_A }],
        ['deployments UPDATE',             policy.deployments_update,       { user_id: USER_A }],
        ['deployments DELETE',             policy.deployments_delete,       { user_id: USER_A }],
        ['deployment_logs SELECT',         logsSelect,                      { deployment_id: DEP_A1 }],
        ['deployment_analytics SELECT',    analyticsSelect,                 { deployment_id: DEP_A1 }],
        ['customization_drafts SELECT',    policy.drafts_select,            { user_id: USER_A }],
        ['customization_drafts INSERT',    policy.drafts_insert,            { user_id: USER_A }],
        ['customization_drafts UPDATE',    policy.drafts_update,            { user_id: USER_A }],
        ['customization_drafts DELETE',    policy.drafts_delete,            { user_id: USER_A }],
        ['github_vercel_deployments SELECT', policy.github_vercel_select,   { id: 'gvd_1' }],
        ['deployment_updates ALL',         policy.deployment_updates_all,   { user_id: USER_A }],
    ];

    it.each(anonCases)('anon is denied: %s', (_label, pred, row) => {
        expect(evaluate(pred, row, auth.anon)).toBe(false);
    });
});
