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
  "Backup, keyring & storage bridges: pre-current BACKUP_FORMAT_VERSION converters, stale securityAnchorBackupMerge.ts bridges (bump BACKUP_FORMAT_VERSION when retiring an older local-schema shape), legacy OPFS/IndexedDB/keyring key fallbacks, and old key-package aliases.",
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
  readonly localSchemaVersion: number;
  readonly backupFormatVersion: number;
}

function stripComments(source: string): string {
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => (token.startsWith("/") ? " " : token),
  );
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
  const schemaDir = join(
    root,
    "packages/core/crates/tearleads-client/src/schema/tables",
  );
  if (!lstatSync(schemaDir).isDirectory()) {
    throw new Error("Expected client SQLite schema directory.");
  }
  for (const entry of readdirSync(schemaDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".rs") ||
      entry.name.includes("test")
    )
      continue;
    const content = stripComments(
      readFileSync(join(schemaDir, entry.name), "utf8"),
    );
    if (/\bfn\s+migrate\b|\bmigrate\s*[:(]/.test(content)) {
      throw new Error(
        `Unledgered SQLite table migrate shim in ${entry.name}; use CANONICAL_LOCAL_SCHEMA_MIGRATIONS.`,
      );
    }
  }
}

function checkLocalSchemaMigrations(root: string): number {
  const baselineFile = join(
    root,
    "packages/core/crates/tearleads-client/src/persistence/migrations.rs",
  );
  const migrationsFile = join(
    root,
    "packages/core/crates/tearleads-client/src/schema/migrations_registry.rs",
  );
  if (!existsSync(baselineFile) || !existsSync(migrationsFile)) {
    throw new Error("Missing client SQLite migration registry.");
  }
  const baselineSource = stripComments(readFileSync(baselineFile, "utf8"));
  if (
    !/pub\s+const\s+LOCAL_SCHEMA_BASELINE_VERSION\s*:\s*u32\s*=\s*1\s*;/.test(
      baselineSource,
    ) ||
    !/pub\s+const\s+LOCAL_SCHEMA_BASELINE_NAME\s*:\s*&str\s*=\s*"baseline"\s*;/.test(
      baselineSource,
    )
  ) {
    throw new Error(
      "Client SQLite baseline migration (version 1) is missing or altered.",
    );
  }
  const source = stripComments(readFileSync(migrationsFile, "utf8"));
  const start = source.indexOf("pub const CANONICAL_LOCAL_SCHEMA_MIGRATIONS");
  const end = source.indexOf("pub const LOCAL_SCHEMA_LATEST_VERSION");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Malformed client SQLite migration registry.");
  }
  const versions = [
    ...source.slice(start, end).matchAll(/\bversion\s*:\s*(\d+)\b/g),
  ].map((match) => Number(match[1]));
  if (versions.length === 0) {
    throw new Error("Client SQLite migrations must remain non-empty.");
  }
  for (const [index, version] of versions.entries()) {
    const expected = index + 2;
    if (version !== expected) {
      throw new Error(
        `Client SQLite migration at index ${index} has version ${version}; expected ${expected}.`,
      );
    }
  }
  const latestMatch = source
    .slice(end)
    .match(
      /pub\s+const\s+LOCAL_SCHEMA_LATEST_VERSION\s*:\s*u32\s*=\s*(\d+)\s*;/,
    );
  const latest = versions.at(-1) ?? 1;
  if (!latestMatch || Number(latestMatch[1]) !== latest) {
    throw new Error(
      `Client SQLite LOCAL_SCHEMA_LATEST_VERSION does not match registry tip ${latest}.`,
    );
  }
  checkSdkSchemaMigrateShims(root);
  return latest;
}

function checkBackupFormatGuard(root: string): number {
  const constantsFile = join(
    root,
    "packages/client-sdk/src/data/backup/backupConstants.ts",
  );
  const headerFile = join(
    root,
    "packages/client-sdk/src/data/backup/backupFileHeader.ts",
  );
  const rustHeaderFile = join(
    root,
    "packages/core/crates/tearleads-client/src/backup/header.rs",
  );
  const rustManifestFile = join(
    root,
    "packages/core/crates/tearleads-engine/src/backup/decoder_chunks.rs",
  );
  if (
    !existsSync(constantsFile) ||
    !existsSync(headerFile) ||
    !existsSync(rustHeaderFile) ||
    !existsSync(rustManifestFile)
  ) {
    throw new Error("Missing local backup format modules.");
  }
  const constantsSource = stripComments(readFileSync(constantsFile, "utf8"));
  const headerSource = stripComments(readFileSync(headerFile, "utf8"));
  const rustHeaderSource = stripComments(readFileSync(rustHeaderFile, "utf8"));
  const rustManifestSource = stripComments(
    readFileSync(rustManifestFile, "utf8"),
  );
  const tsMatch = constantsSource.match(
    /export\s+const\s+BACKUP_FORMAT_VERSION\s*=\s*(\d+)\s*;/,
  );
  const rustMatch = rustHeaderSource.match(
    /pub\s+const\s+BACKUP_FORMAT_VERSION\s*:\s*u16\s*=\s*(\d+)\s*;/,
  );
  const version = tsMatch ? Number(tsMatch[1]) : Number.NaN;
  const rustVersion = rustMatch ? Number(rustMatch[1]) : Number.NaN;
  if (
    !Number.isSafeInteger(version) ||
    version < 19 ||
    rustVersion !== version
  ) {
    throw new Error("Invalid or downgraded BACKUP_FORMAT_VERSION.");
  }
  const strictTsHeaderRefusal =
    /\bversion\s*!==\s*BACKUP_FORMAT_VERSION\b/.test(headerSource);
  const strictRustHeaderRefusal =
    /\bversion\s*!=\s*BACKUP_FORMAT_VERSION\b/.test(rustHeaderSource);
  const strictRustManifestRefusal =
    /\breq_u64\s*\(\s*&map\s*,\s*"version"\s*,\s*"Backup manifest"\s*,?\s*\)\?\s*!=\s*u64::from\(\s*BACKUP_FORMAT_VERSION\s*\)/.test(
      rustManifestSource,
    );
  const combined = `${constantsSource}\n${headerSource}\n${rustHeaderSource}\n${rustManifestSource}`;
  const legacyComparison =
    /(?<![!=])<=?\s*(?:u64::from\(\s*)?BACKUP_FORMAT_VERSION\b|\bBACKUP_FORMAT_VERSION\s*\)?\s*>=?/.test(
      combined,
    );
  if (
    !strictTsHeaderRefusal ||
    !strictRustHeaderRefusal ||
    !strictRustManifestRefusal ||
    legacyComparison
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

export function checkPreResetTiers(
  root: string,
  tiers: readonly ResetTier[],
): ResetHygiene {
  for (const tier of tiers) refuseOverrides({ root, tier });
  const hygiene = checkResetHygiene(root);
  const stateBase = join(homedir(), ".local/state/tearleads-soft-reset");
  const activeLocks = tiers.filter((tier) =>
    Boolean(
      lstatSync(join(stateBase, `${tier}.lock`), { throwIfNoEntry: false }),
    ),
  );
  if (activeLocks.length > 0) {
    const firstLock = join(stateBase, `${activeLocks[0]}.lock`);
    throw new Error(
      `Reset lock exists: ${firstLock}. Investigate the owning run; never blindly rerun.`,
    );
  }
  return hygiene;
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
  const originMain = await run.exec(
    [
      "git",
      "-c",
      "core.fsmonitor=false",
      "for-each-ref",
      "--format=%(objectname)",
      "refs/remotes/origin/main",
    ],
    "bounded-command",
  );
  if (!/^[a-f0-9]{40}$/.test(originMain)) {
    throw new Error("Missing origin/main ref; fetch origin before resetting.");
  }
  const aheadCount = Number(
    await run.exec(
      [
        "git",
        "-c",
        "core.fsmonitor=false",
        "rev-list",
        "--count",
        "HEAD",
        "^refs/remotes/origin/main",
      ],
      "bounded-command",
    ),
  );
  if (!Number.isSafeInteger(aheadCount) || aheadCount !== 0) {
    throw new Error(
      "Reset commit must be merged into origin/main before teardown.",
    );
  }
}

export function printResetAudit(root: string, tiers: readonly ResetTier[]) {
  const hygiene = checkPreResetTiers(root, tiers);
  console.log(`AUDIT — heuristic local reset & compatibility hygiene passed (no cloud calls).
Tiers checked: ${tiers.join(", ")}
API migrations: ${hygiene.schema.migrations.length} journaled entries from 0000_greenfield_baseline (${hygiene.schema.names.length} public tables)
Client SQLite ledger: version ${hygiene.localSchemaVersion} (contiguous steps from baseline v1)
Local backup format: v${hygiene.backupFormatVersion} (strict refusal of older backups)
OpenAPI flag-day ignores: none
Terraform overrides: none
Named compatibility targets to audit & gut before teardown (via ship-pr):
${RESET_SCRUB_TARGETS.map((target) => `- ${target}`).join("\n")}
Guardrails & operational state to preserve:
- Never collapse or edit shipped API Drizzle or client SQLite migrations; keep fresh schema init, strict refusal of obsolete shapes, sync recovery, and signed history.
- Retain Terraform state, download buckets, signing keys, and external Stripe/store records; clear local app data on existing client devices.`);
}
