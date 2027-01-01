import { expect } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function fixture(tier: "prod" | "staging" = "prod") {
  // Git reports physical paths; macOS TMPDIR commonly starts with /var.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "soft-reset-")));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const env = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    TMPDIR: root,
    SOFT_RESET_FIXTURE: root,
    SOFT_RESET_FIXTURE_API_DIR: join(import.meta.dir, "../../../packages/api"),
    SOFT_RESET_FIXTURE_WITNESS_DIR: join(
      import.meta.dir,
      "../../../packages/witness",
    ),
    LANG: "en_US.UTF-8",
  };
  for (const path of [home, repo, bin]) mkdirSync(path);
  writeFileSync(join(root, "tier"), tier);
  mkdirSync(join(repo, "scripts/deploy/softReset"), { recursive: true });
  function write(path: string, text: string) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text, { mode: 0o755 });
  }
  for (const name of readdirSync(import.meta.dir)) {
    if (name.startsWith("softReset") && !name.includes(".test")) {
      cpSync(
        join(import.meta.dir, name),
        join(repo, "scripts/deploy/softReset", name),
        { recursive: true },
      );
    }
  }
  cpSync(
    join(import.meta.dir, "softResetProvider.testUtils.ts"),
    join(root, "provider.ts"),
  );
  const stub = `#!/bin/sh\nSOFT_RESET_FIXTURE='${root}' exec '${process.execPath}' '${root}/provider.ts' "$0" "$@"\n`;
  for (const tool of [
    "bun",
    "bunx",
    "terraform",
    "aws",
    "psql",
    "curl",
    "dig",
    "jq",
  ]) {
    writeFileSync(join(bin, tool), stub, { mode: 0o755 });
  }
  for (const stack of ["postgres", "storage", "edge", "website", "witness"]) {
    write(`terraform/scripts/run-${stack}-stack.sh`, stub);
    for (const tier of ["prod", "staging"])
      mkdirSync(join(repo, "terraform/stacks", tier, stack), {
        recursive: true,
      });
  }
  for (const path of [
    "terraform/scripts/drop-postgres-owned.sh",
    "terraform/scripts/empty-r2-bucket.sh",
    "packages/api/scripts/deployApiMaintenance.sh",
    "packages/api/scripts/deployApi.sh",
    "packages/api/scripts/verifyApi.sh",
    "packages/app-web/scripts/deployAppWeb.sh",
    "packages/website/scripts/deployWebsite.sh",
    "packages/witness/scripts/deployWitness.sh",
  ])
    write(path, stub);
  // Installs the env files a test staged as rotated-worker.env and
  // rotated-witness.env, where the real script would generate them.
  write(
    "scripts/admin/rotateTransparencyLog.sh",
    `#!/bin/sh
set -eu
printf '["rotateTransparencyLog.sh","%s","%s","%s"]\\n' "$@" >>"$SOFT_RESET_FIXTURE/calls.jsonl"
cp "$SOFT_RESET_FIXTURE/rotated-worker.env" "$SOFT_RESET_FIXTURE/worker-$1.env"
cp "$SOFT_RESET_FIXTURE/rotated-witness.env" ".secrets/$1/witness.env"
`,
  );
  write(
    "terraform/scripts/common.sh",
    `
load_secrets_env() {
  if [ -e "$SOFT_RESET_FIXTURE/missing-secrets" ] || [ -e "$SOFT_RESET_FIXTURE/missing-$1-secrets" ]; then
    echo "ERROR: fixture .secrets/$1 is missing" >&2
    return 1
  fi
  export TF_VAR_cloudflare_account_id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  export TF_VAR_planetscale_organization=tearleads TF_VAR_domain=example.test
  export PLANETSCALE_SERVICE_TOKEN_ID=fixture PLANETSCALE_SERVICE_TOKEN=fixture
  export DOCUMENT_SYNC_CURSOR_HMAC_KEY=12345678901234567890123456789012
  export BLOB_GC_HEALTHCHECK_URL=https://example.test/health
  if [ -e "$SOFT_RESET_FIXTURE/reused-transparency-log" ]; then
    export TRANSPARENCY_ACTIVE_LOG_ID=transparency.example.test/v1/prod
    export TRANSPARENCY_LOG_SIGNING_CONFIG_JSON='[{"logId":"transparency.example.test/v1/prod","mlDsa87SeedBase64":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","c2spEd25519SeedBase64":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="}]'
    export TRANSPARENCY_WITNESS_CONFIG_JSON='[{"logId":"transparency.example.test/v1/prod","requiredWitnesses":1,"maxColludingFaults":0,"witnesses":[{"witnessId":"witness.example/v1","submissionUrl":"https://witness.example/v1","ed25519PublicKeyBase64":"AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI="}]}]'
  fi
  if [ -e "$SOFT_RESET_FIXTURE/missing-transparency-signing" ] || [ -e "$SOFT_RESET_FIXTURE/missing-$1-transparency-signing" ]; then
    export TRANSPARENCY_ACTIVE_LOG_ID=transparency.example.test/v1/fresh
  fi
  if [ -f "$SOFT_RESET_FIXTURE/worker-$1.env" ]; then
    set -a
    # shellcheck disable=SC1090
    source "$SOFT_RESET_FIXTURE/worker-$1.env"
    set +a
  fi
}
_source_optional_env_file() {
  if [ -f "$1" ]; then
    set -a
    # shellcheck disable=SC1090
    source "$1"
    set +a
  fi
}
validate_tf_state_env() { :; }
validate_cloudflare_env() { :; }
validate_domain_env() { :; }
validate_stripe_env() { :; }
export_wrangler_env() { :; }
tier_api_hostname() { [ "$1" = prod ] && printf api.example.test || printf api-staging.example.test; }
tier_app_hostname() { [ "$1" = prod ] && printf app.example.test || printf app-staging.example.test; }
tier_demo_hostname() { [ "$1" = prod ] && printf demo.example.test || printf demo-staging.example.test; }
`,
  );
  write(
    "packages/api/scripts/sentryBuild.sh",
    "configure_api_sentry() { :; }\n",
  );
  cpSync(
    join(
      import.meta.dir,
      "../../../packages/api/scripts/workerSecretGuards.sh",
    ),
    join(repo, "packages/api/scripts/workerSecretGuards.sh"),
  );
  write(
    "packages/app-web/scripts/sentryEnv.sh",
    "configure_sentry_env() { :; }\n",
  );
  write("packages/api/wrangler.jsonc", "{}");
  write("packages/api/scripts/workerDefines.ts", "");
  write("packages/app-web/package.json", "{}");
  write("packages/website/package.json", "{}");
  write("packages/witness/wrangler.jsonc", "{}");
  write(
    "packages/core/crates/tearleads-client/src/persistence/migrations.rs",
    `pub const LOCAL_SCHEMA_BASELINE_VERSION: u32 = 1;
pub const LOCAL_SCHEMA_BASELINE_NAME: &str = "baseline";\n`,
  );
  write(
    "packages/core/crates/tearleads-client/src/schema/migrations_registry.rs",
    `pub const CANONICAL_LOCAL_SCHEMA_MIGRATIONS: &[LocalMigrationSpec] = &[
  LocalMigrationSpec { version: 2, name: "step_two" },
];
pub const LOCAL_SCHEMA_LATEST_VERSION: u32 = 2;\n`,
  );
  write(
    "packages/core/crates/tearleads-client/src/schema/tables/users.rs",
    'pub const USERS_DDL: &str = "";\n',
  );
  write(
    "packages/client-sdk/src/data/backup/backupConstants.ts",
    "export const BACKUP_FORMAT_VERSION = 19;\n",
  );
  write(
    "packages/client-sdk/src/data/backup/backupFileHeader.ts",
    'if (version !== BACKUP_FORMAT_VERSION) { throw new Error("unsupported"); }\n',
  );
  write(
    "packages/core/crates/tearleads-client/src/backup/header.rs",
    `pub const BACKUP_FORMAT_VERSION: u16 = 19;
if version != BACKUP_FORMAT_VERSION { return Err("unsupported"); }\n`,
  );
  write(
    "packages/core/crates/tearleads-engine/src/backup/decoder_chunks.rs",
    'if req_u64(&map, "version", "Backup manifest")? != u64::from(BACKUP_FORMAT_VERSION) { return Err("unsupported"); }\n',
  );
  const folder = "packages/api-shared/drizzle";
  const tables = [
    "users",
    "blobs",
    "blob_stages",
    "containers",
    "container_sync_tombstones",
    "job_runs",
  ];
  const original = ["old_users", ...tables.slice(1)];
  write(
    `${folder}/0000_greenfield_baseline.sql`,
    original.map((name) => `CREATE TABLE "${name}" (id text);\n`).join(""),
  );
  write(
    `${folder}/0001_rename_users.sql`,
    'ALTER TABLE "old_users" RENAME TO "users";',
  );
  const entries = [
    { idx: 0, tag: "0000_greenfield_baseline", when: 1000 },
    { idx: 1, tag: "0001_rename_users", when: 2000 },
  ];
  write(`${folder}/meta/_journal.json`, JSON.stringify({ entries }));
  for (const [index, names] of [original, tables].entries()) {
    write(
      `${folder}/meta/000${index}_snapshot.json`,
      JSON.stringify({
        tables: Object.fromEntries(
          names.map((name) => [`public.${name}`, { name, schema: "" }]),
        ),
      }),
    );
  }
  write(".gitignore", "*_override.tf\n.secrets/\nnode_modules/\n");
  write("package.json", "{}");
  for (const args of [
    ["init", "--quiet"],
    ["add", "."],
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  const command = [
    process.execPath,
    join(repo, "scripts/deploy/softReset/softReset.ts"),
    tier,
    "--apply",
    "--confirm",
    `RESET ${tier} APPLICATION DATA`,
  ];
  return {
    root,
    repo,
    home,
    env,
    command,
    write,
    run: () => Bun.spawnSync(command, { cwd: repo, env }),
    calls: () =>
      readFileSync(join(root, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]),
    records: () => {
      const dir = join(home, ".local/state/tearleads-soft-reset");
      const name = readdirSync(dir).find((name) => name.startsWith("run-"));
      if (!name) throw new Error("missing run record");
      return {
        dir: join(dir, name),
        record: JSON.parse(
          readFileSync(join(dir, name, "timings.json"), "utf8"),
        ),
      };
    },
  };
}

export type SoftResetFixture = ReturnType<typeof fixture>;

export function withSoftResetFixture<T>(
  run: (f: SoftResetFixture) => T,
  tier: "prod" | "staging" = "prod",
): T {
  const f = fixture(tier);
  try {
    return run(f);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}

export function softResetLockPath(
  f: SoftResetFixture,
  tier: "prod" | "staging" = "prod",
): string {
  return join(f.home, `.local/state/tearleads-soft-reset/${tier}.lock`);
}

export function writeRootFile(
  f: SoftResetFixture,
  name: string,
  content = "",
): void {
  writeFileSync(join(f.root, name), content);
}

export function writePlanDrift(
  f: SoftResetFixture,
  phases: readonly string[],
  drift: readonly unknown[],
): void {
  writeRootFile(
    f,
    "plan-drift.json",
    JSON.stringify(Object.fromEntries(phases.map((phase) => [phase, drift]))),
  );
}

function readDriftPlans(f: SoftResetFixture, phasePrefix: string) {
  return readFileSync(join(f.root, "drift-plans.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((plan) => plan.phase.startsWith(phasePrefix));
}

export function hasCalledScript(f: SoftResetFixture, script: string): boolean {
  return f.calls().some((call) => call[0] === script);
}

export function expectStepSucceeded(
  steps: readonly { label: string; status: string }[],
  label: string,
): void {
  expect(steps).toContainEqual(
    expect.objectContaining({ label, status: "succeeded" }),
  );
}

export function expectLastStep(
  f: SoftResetFixture,
  label: string,
  status: string,
): void {
  expect(f.records().record.steps.at(-1)).toMatchObject({ label, status });
}

export function expectRefusedDrift(
  f: SoftResetFixture,
  result: ReturnType<SoftResetFixture["run"]>,
  label: string,
) {
  expect(result.exitCode, result.stderr.toString()).toBe(1);
  expect(result.stderr.toString()).toContain(
    "Terraform drift requires manual reconciliation.",
  );
  const { dir, record } = f.records();
  expect(record.steps.at(-1)).toMatchObject({ label, status: "failed" });
  expect(hasCalledScript(f, "deployApi.sh")).toBe(false);
  expect(existsSync(join(dir, "private"))).toBe(true);
  expect(existsSync(softResetLockPath(f))).toBe(true);
  return { dir, record };
}

export function expectDriftSurvivesReset(
  f: SoftResetFixture,
  options: {
    phases: readonly string[];
    drift: readonly unknown[];
    phasePrefix: string;
    succeededSteps: readonly string[];
  },
) {
  writePlanDrift(f, options.phases, options.drift);
  const result = f.run();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const { record } = f.records();
  expect(record.status).toBe("succeeded");
  for (const label of options.succeededSteps)
    expectStepSucceeded(record.steps, label);
  const plans = readDriftPlans(f, options.phasePrefix);
  expect(plans.map((plan) => plan.phase)).toEqual([...options.phases]);
  for (const plan of plans) expect(plan.drift).toEqual([...options.drift]);
  return plans;
}

export function runFaultFixture(
  faultFile: string,
  options: {
    content?: string;
    failedLabel?: string;
    stderrContains?: string;
  },
  verify?: (
    f: SoftResetFixture,
    result: ReturnType<SoftResetFixture["run"]>,
  ) => void,
): void {
  withSoftResetFixture((f) => {
    writeRootFile(f, faultFile, options.content ?? "");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    if (options.failedLabel) expectLastStep(f, options.failedLabel, "failed");
    if (options.stderrContains)
      expect(result.stderr.toString()).toContain(options.stderrContains);
    verify?.(f, result);
  });
}

export function writeGitWrapper(
  f: SoftResetFixture,
  scriptName: string,
  body: string,
): void {
  writeRootFile(
    f,
    scriptName,
    `${body}
const result = Bun.spawnSync(["/usr/bin/git", ...args], { env: process.env });
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.exitCode);
`,
  );
  writeFileSync(
    join(f.root, "bin/git"),
    `#!/bin/sh\nexec '${process.execPath}' '${join(f.root, scriptName)}' "$@"\n`,
    { mode: 0o755 },
  );
}
