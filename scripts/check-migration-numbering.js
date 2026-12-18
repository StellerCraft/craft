const fs = require('node:fs');
const path = require('node:path');

// Migration filenames must be NNN_snake_case_name.sql. Timestamp prefixes are also allowed.
const MIGRATION_NAME_PATTERN = /^(\d+)_[a-z0-9_]+\.sql$/;

// Prefix collisions that already existed before this guard. Applied migrations keep their
// names, so these exact files are grandfathered. Any other file that shares a prefix with
// one of them fails the check. See CONTRIBUTING.md ("Numbering Convention").
const LEGACY_DUPLICATE_MIGRATIONS = new Set([
  '007_secure_token_storage.sql',
  '007_field_encryption_stripe.sql',
  '008_github_vercel_deployments.sql',
  '008_field_encryption_stripe.sql',
  '009_deployment_updates_rollout.sql',
  '009_github_vercel_deployments.sql',
  '010_deployment_soft_delete.sql',
  '010_auth_audit_logs_cross_region.sql',
  '010_deployment_updates_rollout.sql',
  '010_github_app_installations.sql',
  '010_vercel_blue_green_aliases.sql',
  '011_auth_audit_logs_cross_region.sql',
  '011_analytics_query_optimization.sql',
  '011_branding_asset_storage_policy.sql',
  '011_metered_billing_usage_tracking.sql',
  '012_multi_provider_oauth.sql',
  '012_deployment_soft_delete.sql',
  '012_pgcron_automated_cleanup.sql',
  '013_github_webhook_delivery_tracking.sql',
  '013_github_app_installations.sql',
  '014_job_queue.sql',
  '014_email_deliveries.sql',
  '014_vercel_blue_green_aliases.sql',
  '014_orphaned_artifact_cleanup_audit.sql',
  '014_artifact_storage_namespace.sql',
  '014_cron_job_failures.sql',
  '014_cron_checkpoints.sql',
  '014_region_latency_cache.sql',
  '015_analytics_query_optimization.sql',
  '015_job_queue_claim_rpc.sql',
  '016_branding_asset_storage_policy.sql',
  '016_analytics_rollups.sql',
  '016_template_fulltext_search.sql',
  '017_cron_failure_atomic_increment.sql',
  '017_atomic_provider_connections.sql',
  '017_metered_billing_usage_tracking.sql',
  '017_provider_connections_atomic_rpc.sql',
  '017_cron_job_failure_increment_rpc.sql',
  '018_atomic_deployment_build_cache_hash.sql',
  '018_multi_provider_oauth.sql',
  '019_pgcron_automated_cleanup.sql',
  '019_fix_auth_audit_logs_rls.sql',
  '020_fee_bump_usage_records.sql',
  '020_github_webhook_delivery_tracking.sql',
  '021_artifact_storage_namespace.sql',
  '021_payment_idempotency_atomic_key_generation.sql',
  '021_usage_records_atomic_increment_rpc.sql',
  '022_cron_checkpoints.sql',
  '022_atomic_dlq_reprocess_claim.sql',
  '022_payment_idempotency_atomic_key_rpc.sql',
  '023_cron_job_failures.sql',
  '023_remove_superseded_atomic_rpc_functions.sql',
]);

function listSqlFiles(directory) {
  // Case-insensitive match so that `.SQL` files are reported as malformed, not silently skipped.
  return fs.readdirSync(directory).filter((filename) => /\.sql$/i.test(filename));
}

// Compare prefixes by numeric value so `14_x.sql` and `014_y.sql` count as the same number.
function normalizePrefix(prefix) {
  return prefix.replace(/^0+(?=\d)/, '').padStart(3, '0');
}

function findMalformedMigrationNames(directory) {
  return listSqlFiles(directory).filter((filename) => !MIGRATION_NAME_PATTERN.test(filename));
}

function findDuplicateMigrationPrefixes(directory) {
  const migrations = new Map();
  for (const filename of listSqlFiles(directory)) {
    const match = MIGRATION_NAME_PATTERN.exec(filename);
    if (!match) continue;
    const prefix = normalizePrefix(match[1]);
    const files = migrations.get(prefix) ?? [];
    files.push(filename);
    migrations.set(prefix, files);
  }
  return [...migrations.entries()].filter(([, files]) => files.length > 1);
}

function findNewDuplicateMigrationPrefixes(directory) {
  return findDuplicateMigrationPrefixes(directory).filter(([, files]) =>
    files.some((filename) => !LEGACY_DUPLICATE_MIGRATIONS.has(filename)),
  );
}

function checkMigrationNumbering(directory) {
  const malformed = findMalformedMigrationNames(directory);
  const duplicates = findNewDuplicateMigrationPrefixes(directory);
  if (malformed.length === 0 && duplicates.length === 0) return true;

  if (malformed.length > 0) {
    console.error('Malformed Supabase migration filenames (expected NNN_snake_case_name.sql):');
    for (const filename of malformed) console.error(`  ${filename}`);
  }
  if (duplicates.length > 0) {
    console.error('Duplicate Supabase migration number prefixes:');
    for (const [prefix, files] of duplicates) {
      console.error(`  ${prefix}: ${files.join(', ')}`);
    }
  }
  return false;
}

if (require.main === module) {
  const migrationDirectory = path.join(__dirname, '..', 'supabase', 'migrations');
  if (!checkMigrationNumbering(migrationDirectory)) process.exitCode = 1;
}

module.exports = {
  checkMigrationNumbering,
  findDuplicateMigrationPrefixes,
  findMalformedMigrationNames,
  findNewDuplicateMigrationPrefixes,
};
