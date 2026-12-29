import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ResetHygiene } from "./softResetHygiene";
import {
  type Identity,
  object,
  type ProviderRecord,
  parse,
} from "./softResetPlans";
import type { ResetRun } from "./softResetRuntime";
import type { ResetSchema } from "./softResetSchema";

export async function inventory(run: ResetRun, identity: Identity) {
  const output = async (stack: string, name?: string) =>
    run.exec(
      [
        `terraform/scripts/run-${stack}-stack.sh`,
        run.tier,
        "output",
        "-json",
        ...(name ? [name] : []),
      ],
      "terraform-state",
    );
  const database = parse(await output("postgres", "database"));
  const bucket = parse(await output("storage", "bucket"));
  if (
    database.name !== `tearleads-${run.tier}` ||
    database.branch !== "main" ||
    database.organization !== identity.organization ||
    typeof database.branch_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(database.branch_id) ||
    bucket.name !== `tearleads-blobs-${run.tier}` ||
    bucket.account_id !== identity.account
  )
    throw new Error("Resource identity mismatch.");
  const connection = parse(await output("postgres", "api_connection"));
  const storage = parse(await output("storage", "api_storage"));
  if (
    storage.blob_s3_bucket !== bucket.name ||
    storage.blob_s3_endpoint !==
      `https://${identity.account}.r2.cloudflarestorage.com`
  )
    throw new Error("Blob connection identity mismatch.");
  for (const key of [
    "postgres_host",
    "postgres_db",
    "postgres_migration_user",
    "postgres_migration_password",
  ]) {
    if (typeof connection[key] !== "string" || !connection[key])
      throw new Error("Missing migration connection field.");
  }
  if (connection.postgres_migration_port !== "5432")
    throw new Error("Migration connection must use the direct port.");
  const edge = parse(await output("edge"));
  const suffix = run.tier === "prod" ? "" : "-staging";
  const urls = ["api", "app", "demo"].map((name) => {
    const url = object(edge[`${name}_url`]).value;
    if (url !== `https://${name}${suffix}.${identity.domain}`)
      throw new Error("Unexpected public hostname.");
    return String(url);
  });
  const website: unknown = JSON.parse(await output("website", "url"));
  if (
    website !==
    `https://${run.tier === "prod" ? "" : "website-staging."}${identity.domain}`
  )
    throw new Error("Unexpected website hostname.");
  urls.push(String(website));
  return { database, bucket, connection, storage, urls };
}
export type Inventory = Awaited<ReturnType<typeof inventory>>;

export function recordInventory(
  run: ResetRun,
  phase: "before" | "after",
  snapshot: Inventory,
) {
  writeFileSync(
    join(run.dir, `identities-${phase}.json`),
    JSON.stringify(
      {
        database: snapshot.database,
        bucket: snapshot.bucket,
        urls: snapshot.urls,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

export function sameInventory(before: Inventory, after: Inventory) {
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error("Live identities or credentials changed since preflight.");
}

export function bindConnection(snapshot: Inventory, plan: ProviderRecord) {
  const changes = plan.resource_changes;
  if (!Array.isArray(changes)) throw new Error("Missing migration role.");
  const role = changes
    .map(object)
    .find(
      (value) =>
        value.address === "planetscale_postgres_branch_role.migrations",
    );
  const values = object(object(role?.change).after);
  const fields = {
    postgres_host: "access_host_url",
    postgres_db: "database_name",
    postgres_migration_user: "username",
    postgres_migration_password: "password",
  };
  for (const [key, field] of Object.entries(fields)) {
    if (snapshot.connection[key] !== values[field])
      throw new Error("Migration output is not bound to the inspected role.");
  }
}

export async function publicHealth(
  run: ResetRun,
  urls: string[],
  maxAttempts = 1,
  retryDelayMs = 1500,
) {
  for (const url of urls) {
    let ok = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const code = await run.exec(
        [
          "curl",
          "--silent",
          "--show-error",
          "--max-time",
          "20",
          "--output",
          "/dev/null",
          "--write-out",
          "%{http_code}",
          `${url}/`,
        ],
        "bounded-command",
      );
      if (code === "200") {
        ok = true;
        break;
      }
      if (attempt < maxAttempts) await Bun.sleep(retryDelayMs);
    }
    if (!ok) throw new Error("Public health check did not return HTTP 200.");
  }
}

export async function maintenanceHealth(run: ResetRun, urls: string[]) {
  const [apiUrl, ...otherUrls] = urls;
  if (!apiUrl) throw new Error("Missing API public hostname.");
  const response = await run.exec(
    [
      "curl",
      "--silent",
      "--show-error",
      "--max-time",
      "20",
      "--dump-header",
      "-",
      "--output",
      "/dev/null",
      "--write-out",
      "\n%{http_code}",
      `${apiUrl}/`,
    ],
    "bounded-command",
  );
  const lines = response.replaceAll("\r", "").split("\n");
  const code = lines.at(-1)?.trim();
  const servingMaintenance = lines.some((line) =>
    /^x-tearleads-maintenance:\s*reset$/i.test(line.trim()),
  );
  if (code !== "503" || !servingMaintenance) {
    throw new Error(
      "API maintenance response is not active or hostname did not resolve.",
    );
  }
  await publicHealth(run, otherUrls, 4, 1500);
}

export function recordPlanSummary(
  run: ResetRun,
  before: Inventory,
  postgresResources: number,
  storageResources: number,
) {
  const summary = {
    tier: run.tier,
    source: run.sourceSha,
    database: before.database,
    bucket: before.bucket,
    urls: before.urls,
    destroyResources: {
      postgres: postgresResources,
      storage: storageResources,
    },
  };
  writeFileSync(
    join(run.dir, "plan-summary.json"),
    JSON.stringify(summary, null, 2),
    { mode: 0o600 },
  );
  console.log(
    `Verified ${run.tier} target at ${run.sourceSha.slice(0, 12)}: db=${String(before.database.name)} (${String(before.database.branch_id)}), bucket=${String(before.bucket.name)}, urls=${before.urls.join(", ")}`,
  );
}

export function recordResetSummary(
  run: ResetRun,
  before: Inventory,
  after: Inventory,
  hygiene: ResetHygiene,
) {
  const retained = [
    "Terraform backend state and immutable R2 download buckets",
    "Code-signing keys, mobile store registrations, and external Stripe/store billing records",
    `Persistent .secrets/${run.tier}/worker.env keys (DOCUMENT_SYNC_CURSOR_HMAC_KEY, TWO_FACTOR_SECRET_KEY, TRANSPARENCY_LOG_SIGNING_CONFIG_JSON, and TRANSPARENCY_WITNESS_CONFIG_JSON unless rotated separately; TRANSPARENCY_ACTIVE_LOG_ID must be rotated to a fresh logId whenever the live database holds an existing transparency log)`,
  ];
  const followUp = [
    "Existing client devices keep local identity-trust pins and must clear local app data before registering or logging in.",
    "External Stripe/store subscriptions and webhooks outlive a database reset; reconcile provider records separately if needed.",
    "Native desktop and mobile releases are separate from soft-reset; use docs/developer/operations/greenfield-reset-releases.md when full app releases are in scope.",
  ];
  writeFileSync(
    join(run.dir, "summary.json"),
    JSON.stringify(
      {
        tier: run.tier,
        source: run.sourceSha,
        databaseBranchBefore: before.database.branch_id,
        databaseBranchAfter: after.database.branch_id,
        bucket: after.bucket.name,
        urls: after.urls,
        apiMigrations: hygiene.schema.migrations.length,
        publicTables: hygiene.schema.names.length,
        localSchemaVersion: hygiene.localSchemaVersion,
        backupFormatVersion: hygiene.backupFormatVersion,
        retained,
        followUp,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log(
    `Completed ${run.tier} application reset at ${run.sourceSha.slice(0, 12)}: branch ${String(before.database.branch_id)} -> ${String(after.database.branch_id)}, ${hygiene.schema.migrations.length} migrations, ${hygiene.schema.names.length} tables (application data empty).`,
  );
  for (const note of followUp) console.log(`Note: ${note}`);
}

export async function emptyBucket(
  run: ResetRun,
  storage: ProviderRecord,
  requireEmpty = true,
) {
  const env = {
    AWS_ACCESS_KEY_ID: String(storage.blob_s3_access_key_id),
    AWS_SECRET_ACCESS_KEY: String(storage.blob_s3_secret_access_key),
    AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
    AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
  };
  for (const [command, key] of [
    ["list-objects-v2", "Contents"],
    ["list-multipart-uploads", "Uploads"],
  ] as const) {
    const text = await run.exec(
      [
        "aws",
        "--endpoint-url",
        String(storage.blob_s3_endpoint),
        "--region",
        "auto",
        "s3api",
        command,
        "--bucket",
        String(storage.blob_s3_bucket),
        "--output",
        "json",
        ...(!requireEmpty ? ["--max-items", "1"] : []),
      ],
      "bounded-command",
      env,
    );
    const listing = text ? parse(text) : {};
    if (
      requireEmpty &&
      listing[key] !== undefined &&
      (!Array.isArray(listing[key]) || listing[key].length !== 0)
    )
      throw new Error("Application bucket is not empty.");
  }
}

// deploy-api enables every API Worker Cron Trigger (which records its firing
// in job_runs even on an empty database) and provisions at most one active
// transparency_logs metadata row when TRANSPARENCY_ACTIVE_LOG_ID is configured.
// All leaf, entry, tile, and user/organization application tables stay empty.
export const POST_DEPLOY_EXEMPT_TABLES: ReadonlyMap<string, number | null> =
  new Map([
    ["job_runs", null],
    ["transparency_logs", 1],
  ]);

function parseRowCountEntry(entry: unknown): readonly [string, number] {
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    throw new Error("Invalid database verification result.");
  const { name, rows: count } = object(entry);
  if (
    typeof name !== "string" ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0
  )
    throw new Error("Invalid database verification result.");
  return [name, count];
}

function parseRowCountMap(
  rows: unknown,
  expectedLength: number,
): Map<string, number> {
  if (!Array.isArray(rows) || rows.length !== expectedLength)
    throw new Error("Invalid database verification result.");
  const counted = new Map<string, number>();
  for (const entry of rows) {
    const [name, count] = parseRowCountEntry(entry);
    if (counted.has(name))
      throw new Error("Invalid database verification result.");
    counted.set(name, count);
  }
  return counted;
}

export function validatePostMigrationRowCounts(
  rows: unknown,
  expectedNames: readonly string[],
): Readonly<Record<string, number>> {
  const counted = parseRowCountMap(rows, expectedNames.length);
  const exemptTableRows: Record<string, number> = {};
  let hasApplicationData = false;
  for (const name of expectedNames) {
    const count = counted.get(name);
    if (count === undefined)
      throw new Error("Invalid database verification result.");
    if (!POST_DEPLOY_EXEMPT_TABLES.has(name)) {
      if (count !== 0) hasApplicationData = true;
      continue;
    }
    const maxRows = POST_DEPLOY_EXEMPT_TABLES.get(name) ?? null;
    if (maxRows !== null && count > maxRows) hasApplicationData = true;
    else exemptTableRows[name] = count;
  }
  if (hasApplicationData)
    throw new Error("Application data is not empty after migration.");
  return exemptTableRows;
}

function readOnlyPostgresEnv(connection: ProviderRecord) {
  return {
    PGHOST: String(connection.postgres_host),
    PGPORT: "5432",
    PGDATABASE: String(connection.postgres_db),
    PGUSER: String(connection.postgres_migration_user),
    PGPASSWORD: String(connection.postgres_migration_password),
    PGSSLMODE: "verify-full",
    PGSSLROOTCERT: "system",
    PGCONNECT_TIMEOUT: "15",
    PGOPTIONS: "-c default_transaction_read_only=on -c statement_timeout=15000",
  };
}

async function runReadOnlyPostgresJsonQuery(
  run: ResetRun,
  connection: ProviderRecord,
  sql: string,
): Promise<unknown> {
  const text = await run.exec(
    ["psql", "-X", "-w", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql],
    "bounded-command",
    readOnlyPostgresEnv(connection),
  );
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid database verification result.");
  }
}

export function validateSoftResetTransparencyLogIds(
  existingLogIds: unknown,
  configuredLogId: string,
  tier: string,
): readonly string[] {
  if (
    !Array.isArray(existingLogIds) ||
    !existingLogIds.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error("Invalid database verification result.");
  }
  if (existingLogIds.includes(configuredLogId)) {
    throw new Error(
      `TRANSPARENCY_ACTIVE_LOG_ID (${configuredLogId}) already exists in the ${tier} database; configure a fresh logId in .secrets/${tier}/worker.env before soft-resetting so witnesses and clients never observe a split history.`,
    );
  }
  return existingLogIds;
}

export async function assertTransparencyLogIdNotReused(
  run: ResetRun,
  connection: ProviderRecord,
  configuredLogId: string,
): Promise<void> {
  const existing = await runReadOnlyPostgresJsonQuery(
    run,
    connection,
    "SELECT CASE WHEN to_regclass('public.transparency_logs') IS NULL THEN '[]'::json ELSE coalesce((SELECT json_agg(log_id ORDER BY log_id) FROM public.transparency_logs), '[]'::json) END",
  );
  const existingLogIds = validateSoftResetTransparencyLogIds(
    existing,
    configuredLogId,
    run.tier,
  );
  writeFileSync(
    join(run.dir, "transparency-logs-before.json"),
    JSON.stringify({ configuredLogId, existingLogIds }, null, 2),
    { mode: 0o600 },
  );
}

export async function databaseCheck(
  run: ResetRun,
  connection: ProviderRecord,
  expected: "reachable" | "empty" | ResetSchema,
) {
  const query = (sql: string) =>
    runReadOnlyPostgresJsonQuery(run, connection, sql);
  if (expected === "reachable") {
    if (
      (await query("SELECT to_json(current_database())")) !==
      connection.postgres_db
    )
      throw new Error("Direct database connection identity mismatch.");
    return;
  }
  if (expected === "empty") {
    const rows = await query(
      "SELECT coalesce(json_agg(c.relname), '[]'::json) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','drizzle')",
    );
    if (!Array.isArray(rows) || rows.length)
      throw new Error("Application public/drizzle relations still exist.");
    return;
  }
  // pg_tables.tablename is name with C collation, not the database locale.
  // Its bytewise order matches the snapshot's ASCII identifier sort.
  const names = await query(
    "SELECT coalesce(json_agg(tablename ORDER BY tablename), '[]'::json) FROM pg_tables WHERE schemaname='public'",
  );
  if (JSON.stringify(names) !== JSON.stringify(expected.names))
    throw new Error(
      "Initialized tables differ from the current migration snapshot.",
    );
  const rows = await query(
    `SELECT json_agg(t) FROM (${expected.names.map((name) => `SELECT '${name}' AS name, count(*)::int AS rows FROM public."${name}"`).join(" UNION ALL ")}) t`,
  );
  const cronTableRows = validatePostMigrationRowCounts(rows, expected.names);
  const migrations = await query(
    "SELECT json_agg(json_build_array(created_at, hash) ORDER BY id) FROM drizzle.__drizzle_migrations",
  );
  if (JSON.stringify(migrations) !== JSON.stringify(expected.migrations))
    throw new Error(
      "Migration journal does not match the source migration history.",
    );
  writeFileSync(
    join(run.dir, "schema.json"),
    JSON.stringify({
      tables: expected.names,
      baseline: expected.migrations[0]?.[1],
      migrations: expected.migrations,
      applicationDataEmpty: true,
      cronTableRows,
    }),
    { mode: 0o600 },
  );
}
