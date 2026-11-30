import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ResetRun, refuseOverrides } from "./softResetRuntime";
import { type ResetSchema, readResetSchema } from "./softResetSchema";

export type ResetTier = "prod" | "staging";

export const RESET_SCRUB_TARGETS = [
  "OpenAPI & wire shims: temporary openApiCompatibilityErrors.ignore/openApiCustomCompatibility.ignore entries, rollout-only optional fields, and dual-version routes/validators.",
  "Dual readers/writers: legacy envelope, header, cursor, WS frame, rotation-baseline, or blob-stage fallback decoders across API and client-sdk (keep assertExactKeys refusal).",
  "Transitional schema paths: app host-table SqlTableSchema.migrate shims for pre-reset projections and nullable-for-rollout API columns (drop via new append-only migrations; never collapse shipped ledgers).",
  "Backup, keyring & storage bridges: pre-current BACKUP_FORMAT_VERSION converters, stale security-anchor backup column shims, legacy OPFS/IndexedDB/keyring key fallbacks, and old key-package aliases.",
  "SDK, app & Worker flags: pass-through re-export shims, deprecated TearleadsOptions/public exports, and one-off rollout defines or env toggles.",
  "Deploy, CLI & release aliases: retired CLI/deploy flag aliases, obsolete desktop updater/manifest channel aliases, and leftover migration-backfill scripts.",
  "Legacy-acceptance fixtures: tests that assert converting or accepting retired formats (preserve negative tests proving strict refusal of obsolete shapes).",
] as const;

const OPENAPI_IGNORE_FILES = [
  "scripts/checks/openApiCompatibilityErrors.ignore",
  "scripts/checks/openApiCustomCompatibility.ignore",
] as const;

export interface ResetHygiene {
  readonly schema: ResetSchema;
  readonly localSchemaVersion: number | null;
  readonly backupFormatVersion: number | null;
}

function checkOpenApiIgnores(root: string) {
  for (const relativePath of OPENAPI_IGNORE_FILES) {
    if (lstatSync(join(root, relativePath), { throwIfNoEntry: false })) {
      throw new Error(
        `Temporary OpenAPI compatibility ignore file exists (${relativePath}); complete the compatibility scrub before resetting.`,
      );
    }
  }
}

function checkSdkSchemaMigrateShims(root: string) {
  const schemaDir = join(root, "packages/client-sdk/src/data/sqlite/schema");
  if (!lstatSync(schemaDir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(schemaDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".ts") ||
      entry.name.includes(".test.")
    )
      continue;
    const content = readFileSync(join(schemaDir, entry.name), "utf8");
    if (/\bmigrate\s*[:(]/.test(content)) {
      throw new Error(
        `Unledgered SQLite table migrate shim in ${entry.name}; use localSchemaMigrations.`,
      );
    }
  }
}

function checkLocalSchemaMigrations(root: string): number | null {
  const migrationsFile = join(
    root,
    "packages/client-sdk/src/data/sqlite/migrations/localSchemaMigrations.ts",
  );
  if (!existsSync(migrationsFile)) return null;
  const source = readFileSync(migrationsFile, "utf8");
  if (
    !/export const LOCAL_SCHEMA_BASELINE:\s*LocalSchemaStep\s*=\s*\{\s*name:\s*"baseline",\s*version:\s*1,?\s*\}/s.test(
      source,
    )
  ) {
    throw new Error(
      "Client SQLite baseline migration (version 1) is missing or altered.",
    );
  }
  const start = source.indexOf("export const localSchemaMigrations");
  const end = source.indexOf("export function assertLocalSchemaMigrations");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Malformed client SQLite migration registry.");
  }
  const versions = [
    ...source.slice(start, end).matchAll(/\bversion:\s*(\d+)\b/g),
  ].map((match) => Number(match[1]));
  if (versions.length === 0) {
    throw new Error("Client SQLite migrations must remain append-only.");
  }
  for (const [index, version] of versions.entries()) {
    const expected = index + 2;
    if (version !== expected) {
      throw new Error(
        `Client SQLite migration at index ${index} has version ${version}; expected ${expected}.`,
      );
    }
  }
  checkSdkSchemaMigrateShims(root);
  return versions.at(-1) ?? 1;
}

function checkBackupFormatGuard(root: string): number | null {
  const payloadFile = join(
    root,
    "packages/app/src/providers/db/localBackupPayload.ts",
  );
  if (!existsSync(payloadFile)) return null;
  const formatFile = join(
    root,
    "packages/app/src/providers/db/localBackupFormat.ts",
  );
  if (!existsSync(formatFile)) {
    throw new Error("Missing localBackupFormat.ts alongside backup payload.");
  }
  const payloadSource = readFileSync(payloadFile, "utf8");
  const formatSource = readFileSync(formatFile, "utf8");
  const match = payloadSource.match(
    /export const BACKUP_FORMAT_VERSION\s*=\s*(\d+)\s*;/,
  );
  const version = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(version) || version < 17) {
    throw new Error("Invalid or downgraded BACKUP_FORMAT_VERSION.");
  }
  if (
    !payloadSource.includes(
      'readProperty(payload, "version") !== BACKUP_FORMAT_VERSION',
    ) ||
    !formatSource.includes(
      'readProperty(envelope, "version") !== BACKUP_FORMAT_VERSION',
    ) ||
    /version["')]?\s*<\s*BACKUP_FORMAT_VERSION/.test(
      `${payloadSource}\n${formatSource}`,
    )
  ) {
    throw new Error(
      "Local backup format must strictly refuse obsolete versions without legacy conversion.",
    );
  }
  return version;
}

export function checkResetHygiene(root: string): ResetHygiene {
  checkOpenApiIgnores(root);
  const schema = readResetSchema(root);
  const localSchemaVersion = checkLocalSchemaMigrations(root);
  const backupFormatVersion = checkBackupFormatGuard(root);
  return { schema, localSchemaVersion, backupFormatVersion };
}

export async function verifyMergedOriginHead(run: ResetRun) {
  const remotes = (
    await run.exec(
      ["git", "-c", "core.fsmonitor=false", "remote"],
      "bounded-command",
    )
  )
    .split("\n")
    .filter(Boolean);
  if (!remotes.includes("origin")) return;
  try {
    await run.exec(
      [
        "git",
        "-c",
        "core.fsmonitor=false",
        "rev-parse",
        "--verify",
        "refs/remotes/origin/main^{commit}",
      ],
      "bounded-command",
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("git failed;")) {
      throw new Error(
        "Missing origin/main ref; fetch origin before resetting.",
      );
    }
    throw error;
  }
  try {
    await run.exec(
      [
        "git",
        "-c",
        "core.fsmonitor=false",
        "merge-base",
        "--is-ancestor",
        "HEAD",
        "refs/remotes/origin/main",
      ],
      "bounded-command",
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("git failed;")) {
      throw new Error(
        "Reset commit must be merged into origin/main before teardown.",
      );
    }
    throw error;
  }
}

export function printResetAudit(root: string, tiers: readonly ResetTier[]) {
  for (const tier of tiers) refuseOverrides({ root, tier });
  const hygiene = checkResetHygiene(root);
  const stateBase = join(homedir(), ".local/state/tearleads-soft-reset");
  const activeLocks = tiers.filter((tier) =>
    Boolean(
      lstatSync(join(stateBase, `${tier}.lock`), { throwIfNoEntry: false }),
    ),
  );
  if (activeLocks.length > 0) {
    throw new Error(
      `Active reset lock exists for ${activeLocks.join(", ")} under ${stateBase}; inspect the owning run before resetting.`,
    );
  }
  console.log(`AUDIT — local reset & compatibility hygiene passed (no cloud calls).
Tiers checked: ${tiers.join(", ")}
API migrations: ${hygiene.schema.migrations.length} append-only entries from 0000_greenfield_baseline (${hygiene.schema.names.length} public tables)
Client SQLite ledger: ${hygiene.localSchemaVersion === null ? "not present in checkout" : `version ${hygiene.localSchemaVersion} (append-only from baseline v1)`}
Local backup format: ${hygiene.backupFormatVersion === null ? "not present in checkout" : `v${hygiene.backupFormatVersion} (strict refusal of older backups)`}
OpenAPI flag-day ignores: none
Terraform overrides: none
Named compatibility targets to audit & gut before teardown (via ship-pr):
${RESET_SCRUB_TARGETS.map((target) => `- ${target}`).join("\n")}
Guardrails & operational state to preserve:
- Never collapse or edit shipped API Drizzle or client SQLite migrations; keep fresh schema init, strict refusal of obsolete shapes, sync recovery, and signed history.
- Retain Terraform state, download buckets, signing keys, and external Stripe/store records; clear local app data on existing client devices.`);
}
