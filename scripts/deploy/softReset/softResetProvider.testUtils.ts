// Executable stand-in for provider/deployment CLIs; never imports application code.

import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

const {
  PGDATABASE: pgDatabase,
  SOFT_RESET_FIXTURE: root,
  SOFT_RESET_FIXTURE_API_DIR: apiDir,
  SOFT_RESET_FIXTURE_WITNESS_DIR: witnessDir,
  TEARLEADS_TEARDOWN_TIER: teardownTier,
} = process.env;
if (!root) throw new Error("fixture only");
const tool = basename(process.argv[2] ?? "");
const args = process.argv.slice(3);
const logJson = (file: string, value: unknown) =>
  appendFileSync(join(root, file), `${JSON.stringify(value)}\n`);
logJson("calls.jsonl", [tool, ...args]);
logJson("teardown-tier.jsonl", { tool, tier: teardownTier ?? null });
const account = "a".repeat(32);
const tier =
  args[0] === "prod" || args[0] === "staging"
    ? args[0]
    : pgDatabase?.startsWith("tearleads-")
      ? pgDatabase.slice("tearleads-".length)
      : readFileSync(join(root, "tier"), "utf8");
const database = `tearleads-${tier}`;
const bucket = `tearleads-blobs-${tier}`;
const pgRole = (role: string) => ({
  organization: "tearleads",
  database,
  branch: "main",
  name: `tearleads-${role}`,
  access_host_url: "fixture.psdb.cloud",
  database_name: database,
  username: role,
});
const postgres = {
  "restapi_object.database": {
    path: "/organizations/tearleads/databases",
    data: JSON.stringify({ name: database, kind: "postgresql" }),
    id: database,
  },
  "restapi_object.main_protection": {
    path: `/organizations/tearleads/databases/${database}/branches/main`,
    object_id: "main",
  },
  "planetscale_postgres_branch_role.runtime": pgRole("runtime"),
  "planetscale_postgres_branch_role.migrations": {
    ...pgRole("migrations"),
    password: "SECRET_CANARY",
  },
  "cloudflare_hyperdrive_config.api": {
    account_id: account,
    name: `tearleads-api-${tier}`,
  },
};
const bucketRef = { account_id: account, bucket_name: bucket };
const storage = {
  "cloudflare_r2_bucket.blobs": { account_id: account, name: bucket },
  "module.storage.cloudflare_r2_managed_domain.storage": bucketRef,
  "module.storage.cloudflare_r2_bucket_lifecycle.storage": bucketRef,
  "module.storage.cloudflare_r2_bucket_cors.downloads[0]": bucketRef,
  "module.storage.cloudflare_account_token.objects": {
    account_id: account,
    name: `${bucket}-objects`,
    policies: [
      {
        effect: "allow",
        permission_groups: [{ id: "2efd5506f9c8494dacb1fa10a3e7d5b6" }],
        resources: JSON.stringify({
          [`com.cloudflare.edge.r2.bucket.${account}_default_${bucket}`]: "*",
        }),
      },
    ],
  },
};
const fault = (name: string) => existsSync(join(root, name));
const tierState = (name: string) =>
  fault("multi-tier") ? fault(`${tier}-${name}`) : fault(name);
const markTierState = (name: string) => {
  writeFileSync(join(root, name), "");
  writeFileSync(join(root, `${tier}-${name}`), "");
};
const failing = fault("fail") && readFileSync(join(root, "fail"), "utf8");
if (failing && [tool, ...args].includes(failing)) {
  console.error("SECRET_CANARY");
  process.exit(9);
}
function output(value: unknown) {
  console.log(JSON.stringify(value));
}
async function blockUntilKilled(fixtureRoot: string) {
  process.on("SIGTERM", () => {});
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)',
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  const pidsPath = join(fixtureRoot, "child-pids.json");
  writeFileSync(`${pidsPath}.tmp`, JSON.stringify([process.pid, child.pid]));
  renameSync(`${pidsPath}.tmp`, pidsPath);
  await new Promise(() => setInterval(() => {}, 1000));
}
if (tool === "bun") {
  const isInstall = args[0] === "install" && args.includes("--frozen-lockfile");
  const isWebsite =
    args.includes("build") &&
    args.some((arg) => arg.endsWith("/packages/website"));
  if (isInstall && fault("fail-install")) process.exit(6);
  if (isInstall && fault("leftover-install")) {
    const ready = join(root, "leftover-install-ready");
    Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { renameSync, writeFileSync } = require("node:fs"); const ready = ${JSON.stringify(ready)}; process.on("SIGTERM", () => process.exit(0)); writeFileSync(ready + ".tmp", String(process.pid)); renameSync(ready + ".tmp", ready); setInterval(() => {}, 1000);`,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    while (!existsSync(ready)) await Bun.sleep(10);
    process.exit(0);
  }
  if (
    args[0] === "run" &&
    args[1] === "build:runtime" &&
    fault("fail-runtime-build")
  ) {
    console.log("LOCAL_BUILD_STDOUT_DIAGNOSTIC");
    console.error("LOCAL_BUILD_STDERR_DIAGNOSTIC");
    process.exit(8);
  }
  if (args.includes("prepare:devkit") && fault("fail-devkit")) process.exit(8);
  if (
    isWebsite &&
    (fault("fail-website") ||
      (fault("fail-after-staging-website") &&
        fault("staging-website-deployed")))
  ) {
    console.error("SECRET_CANARY Screenshot provenance is incomplete.");
    process.exit(7);
  }
  if (isWebsite && fault("block-website")) await blockUntilKilled(root);
  if (
    args.includes("build") &&
    args.some((arg) => arg.endsWith("/packages/app-web")) &&
    fault("fail-web")
  ) {
    console.error("SECRET_CANARY web build failed.");
    process.exit(8);
  }
}
if (tool === "deployApiMaintenance.sh" && fault("dirty-during-maintenance"))
  writeFileSync(join(root, "repo/package.json"), '{"changed":true}');
if (tool === "deployApiMaintenance.sh" && fault("replace-lock")) {
  const lock = join(root, "home/.local/state/tearleads-soft-reset/prod.lock");
  renameSync(lock, join(root, "original-lock"));
  mkdirSync(lock);
  writeFileSync(join(lock, "owner.json"), "foreign owner");
}
if (tool === "deployApiMaintenance.sh" && fault("block-maintenance"))
  await blockUntilKilled(root);
if (tool === "deployApiMaintenance.sh") markTierState("maintenance-complete");
if (
  tool === "deployApiMaintenance.sh" &&
  fault("change-storage-plan-after-show")
)
  appendFileSync(readFileSync(join(root, "storage-plan-path"), "utf8"), "\n");
if (tool === "deployWebsite.sh") markTierState("website-deployed");
if (tool.startsWith("run-")) {
  const stack = tool.split("-")[1];
  const recreated = tierState(`${stack}-created`);
  if (args[1] === "output") {
    if (args[3] === "hyperdrive_id") console.log("a".repeat(32));
    else if (stack === "postgres" && args[3] === "database")
      output({
        name: fault("wrong-database") ? "wrong" : database,
        branch: "main",
        branch_id: fault("invalid-branch-id")
          ? "bad branch\nSECRET_CANARY"
          : fault("changed-public-inventory") && tierState("website-deployed")
            ? "changed-after-deploy"
            : fault("changed-maintenance-inventory") &&
                tierState("maintenance-complete") &&
                !recreated
              ? "changed-before-drop"
              : recreated && !fault("old-branch")
                ? "new-branch"
                : "old-branch",
        organization: "tearleads",
      });
    else if (stack === "postgres")
      output({
        postgres_host: "fixture.psdb.cloud",
        postgres_db: database,
        postgres_migration_port: "5432",
        postgres_migration_user: "migrations",
        postgres_migration_password: fault("unbound-migration")
          ? "DIFFERENT_MIGRATION_SECRET_CANARY"
          : "SECRET_CANARY",
      });
    else if (stack === "storage" && args[3] === "bucket")
      output({
        name: bucket,
        account_id: fault("wrong-account") ? "b".repeat(32) : account,
      });
    else if (stack === "storage")
      output({
        blob_s3_bucket: bucket,
        blob_s3_endpoint: `https://${account}.r2.cloudflarestorage.com`,
        blob_s3_access_key_id: "fixture",
        blob_s3_secret_access_key:
          fault("changed-blob-credentials") && tierState("postgres-destroyed")
            ? "CHANGED_BLOB_SECRET_CANARY"
            : "SECRET_CANARY",
      });
    else if (stack === "edge")
      output(
        Object.fromEntries(
          ["api", "app", "demo"].map((name) => [
            `${name}_url`,
            {
              value: `https://${name}${tier === "staging" ? "-staging" : ""}.example.test`,
            },
          ]),
        ),
      );
    else
      output(
        `https://${tier === "staging" ? "website-staging." : ""}example.test`,
      );
  }
  if (args[1] === "plan") {
    const action = args.includes("-destroy")
      ? "delete"
      : tierState(`${stack}-destroyed`) && !recreated
        ? "create"
        : "no-op";
    const values = stack === "postgres" ? postgres : storage;
    const changes: Record<string, unknown>[] = Object.entries(values).map(
      ([address, value]) => ({
        address,
        mode: "managed",
        change: {
          actions: [action],
          before: action === "create" ? null : value,
          after: action === "delete" ? null : value,
        },
      }),
    );
    if (fault("wrong-create") && action === "create" && stack === "postgres") {
      changes[4] = {
        address: "cloudflare_hyperdrive_config.api",
        mode: "managed",
        change: {
          actions: ["create"],
          before: null,
          after: { account_id: "WRONG", name: `tearleads-api-${tier}` },
          after_unknown: { account_id: true },
        },
      };
    }
    if (fault("bad-plan") && action === "delete")
      changes.push({
        address: "cloudflare_r2_bucket.downloads",
        mode: "managed",
        change: {
          actions: ["delete"],
          before: { account_id: account, name: "downloads" },
          after: null,
        },
      });
    const file = args.find((a) => a.startsWith("-out="))?.slice(5);
    if (!file) throw new Error("plan not saved");
    if (
      fault("replace-override") &&
      action === "delete" &&
      stack === "storage"
    ) {
      const override = join(
        root,
        "repo/terraform/stacks",
        tier,
        stack,
        "soft_reset_override.tf",
      );
      renameSync(override, join(root, "original-override"));
      writeFileSync(override, "foreign replacement");
    }
    const phase = `${stack}-${action}${recreated ? "-recreated" : ""}`;
    const drift = fault("plan-drift.json")
      ? (JSON.parse(readFileSync(join(root, "plan-drift.json"), "utf8"))[
          phase
        ] ?? [])
      : fault("drift")
        ? [{ change: { actions: ["update"] } }]
        : [];
    if (fault("plan-drift.json"))
      appendFileSync(
        join(root, "drift-plans.jsonl"),
        `${JSON.stringify({ phase, drift, actions: changes.map(({ change }) => change) })}\n`,
      );
    writeFileSync(
      file,
      JSON.stringify({
        format_version: "1.2",
        resource_changes: changes,
        resource_drift: drift,
        variables: {
          cloudflare_account_id: { value: account },
          planetscale_database: { value: database },
          planetscale_organization: { value: "tearleads" },
        },
      }),
    );
  }
  if (args[1] === "apply") {
    const plan = JSON.parse(readFileSync(args[2] ?? "", "utf8"));
    const action = plan.resource_changes[0].change.actions[0];
    markTierState(`${stack}-${action === "delete" ? "destroyed" : "created"}`);
  }
} else if (tool === "terraform") {
  const file = args.at(-1) ?? "";
  const plan = JSON.parse(readFileSync(file, "utf8"));
  if (fault("plan-mutation.json")) {
    const mutation = JSON.parse(
      readFileSync(join(root, "plan-mutation.json"), "utf8"),
    );
    if (basename(file) === mutation.file) {
      let target = plan;
      for (const key of mutation.path.slice(0, -1)) target = target[key];
      target[mutation.path.at(-1)] = mutation.value;
    }
  }
  console.log(JSON.stringify(plan));
  if (basename(file) === "storage-delete.tfplan")
    writeFileSync(join(root, "storage-plan-path"), file);
  if (
    fault("change-plan-during-show") ||
    (fault("change-storage-plan-during-show") &&
      basename(file) === "storage-no-op.tfplan")
  )
    appendFileSync(file, "\n");
} else if (tool === "curl") {
  if (args.includes("--dump-header")) {
    if (fault("maintenance-nxdomain")) process.exit(6);
    if (fault("maintenance-not-serving")) {
      console.log("HTTP/2 200\r\n\r\n\n200");
    } else if (fault("maintenance-missing-header")) {
      console.log("HTTP/2 503\r\n\r\n\n503");
    } else if (fault("maintenance-wrong-status")) {
      console.log("HTTP/2 200\r\nx-tearleads-maintenance: reset\r\n\r\n\n200");
    } else {
      console.log(
        "HTTP/2 503\r\nretry-after: 120\r\nx-tearleads-maintenance: reset\r\n\r\n\n503",
      );
    }
  } else if (
    fault("transient-maintenance-app-blip") &&
    tierState("maintenance-complete") &&
    !tierState("api-deployed") &&
    !fault("transient-blip-seen")
  ) {
    writeFileSync(join(root, "transient-blip-seen"), "");
    console.log("502");
  } else if (
    fault("maintenance-app-down") &&
    tierState("maintenance-complete") &&
    !tierState("api-deployed")
  ) {
    console.log("502");
  } else {
    console.log("200");
  }
} else if (tool === "psql") {
  // PostgreSQL catalog name columns use C order even in locale databases.
  const tables = [
    "blob_stages",
    "blobs",
    "container_sync_tombstones",
    "containers",
    "job_runs",
    "users",
  ];
  const {
    PGSSLMODE,
    PGSSLROOTCERT,
    PGPORT,
    PGOPTIONS,
    DATABASE_URL,
    POSTGRES_URL,
  } = process.env;
  if (
    PGSSLMODE !== "verify-full" ||
    PGSSLROOTCERT !== "system" ||
    PGPORT !== "5432" ||
    !PGOPTIONS?.includes("default_transaction_read_only=on") ||
    DATABASE_URL ||
    POSTGRES_URL
  )
    throw new Error("Unsafe database probe configuration");
  const sql = args.at(-1) ?? "";
  if (sql.includes("current_database()")) output(`tearleads-${tier}`);
  else if (sql.includes("to_regclass('public.transparency_logs')"))
    output(!fault("no-transparency-table"));
  else if (sql.includes("FROM public.transparency_logs"))
    output(
      fault("reused-transparency-log")
        ? ["transparency.example.test/v1/prod"]
        : [],
    );
  else if (sql.includes("pg_tables"))
    output(fault("wrong-schema") ? tables.slice(0, -1) : tables);
  else if (sql.includes("__drizzle_migrations")) {
    const files = ["0000_greenfield_baseline.sql", "0001_rename_users.sql"];
    if (fault("missing-migration")) files.pop();
    output(
      files.map((file, index) => [
        (index + 1) * 1000 + Number(fault("wrong-migration-time")),
        fault("wrong-migration-hash")
          ? "0".repeat(64)
          : createHash("sha256")
              .update(
                readFileSync(
                  join(root, "repo/packages/api-shared/drizzle", file),
                ),
              )
              .digest("hex"),
      ]),
    );
  } else
    output(
      tierState("api-deployed")
        ? fault("duplicate-row-count")
          ? tables.map((name) => ({
              name: name === "users" ? "job_runs" : name,
              rows: 0,
            }))
          : tables.map((name) => ({
              name,
              rows:
                fault("non-empty-data") && name === "users"
                  ? 1
                  : fault("cron-job-run") && name === "job_runs"
                    ? 2
                    : 0,
            }))
        : fault("old-relations")
          ? ["users"]
          : [],
    );
} else if (tool === "aws") {
  for (const key of "AWS_PROFILE AWS_DEFAULT_PROFILE AWS_SESSION_TOKEN AWS_SECURITY_TOKEN".split(
    " ",
  ))
    if (key in process.env) throw new Error(`Unexpected inherited ${key}`);
  output(fault("old-blobs") ? { Contents: [{ Key: "old" }] } : {});
} else if (tool === "deployApi.sh") {
  if (fault("fail-staging-deploy-api") && tier === "staging") process.exit(11);
  markTierState("api-deployed");
} else if (tool === "bunx" && args.includes("secret")) {
  const sTier = args.includes("--env") ? args[args.indexOf("--env") + 1] : "";
  const held = Object.entries({
    "held-two-factor-key": "TWO_FACTOR_SECRET_KEY",
    "held-transparency-signing-config": "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
    "held-transparency-active-log": "TRANSPARENCY_ACTIVE_LOG_ID",
  }).flatMap(([k, name]) =>
    fault(k) || (sTier ? fault(`${sTier}-${k}`) : false) ? [{ name }] : [],
  );
  output(held);
} else if (tool === "jq" && args.includes(".[].name")) {
  for (const r of JSON.parse(readFileSync(0, "utf8") || "[]"))
    if (r?.name) console.log(r.name);
} else if (tool === "bun") {
  const realCwd = args[1]?.includes("validateTransparencyEnvConfig")
    ? (apiDir ?? join(root, "repo/packages/api"))
    : args[0] === "scripts/validateWitnessEnv.ts"
      ? (witnessDir ?? join(root, "repo/packages/witness"))
      : undefined;
  if (realCwd !== undefined)
    process.exit(
      Bun.spawnSync([process.execPath, ...args], {
        cwd: realCwd,
        stdio: ["ignore", "inherit", "inherit"],
      }).exitCode ?? 1,
    );
  if (args[0] === "scripts/workerDefines.ts" && !fault("empty-worker-defines"))
    console.log("ENVIRONMENT:production");
}
