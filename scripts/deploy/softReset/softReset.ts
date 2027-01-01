#!/usr/bin/env bun
// Intentionally explicit: a reset is not a retryable deployment workflow.
import { resolve } from "node:path";
import {
  bindConnection,
  databaseCheck,
  emptyBucket,
  inventory,
  maintenanceHealth,
  publicHealth,
  recordInventory,
  recordPlanSummary,
  recordResetSummary,
  sameInventory,
} from "./softResetChecks";
import {
  checkPreResetTiers,
  checkResetHygiene,
  printResetAudit,
  type ResetTier,
  verifyMergedOriginHead,
} from "./softResetHygiene";
import {
  applyPlan,
  type Identity,
  object,
  parse,
  savedPlan,
} from "./softResetPlans";
import { DescendantCleanupError } from "./softResetProcess";
import type { InterruptPolicy } from "./softResetProcessState";
import { ResetRun, refuseOverrides } from "./softResetRuntime";
import {
  readTransparencyLogPlan,
  rotateTransparencyLog,
} from "./softResetTransparencyChecks";

function parseCredentialsIdentity(output: string): Identity {
  const {
    account,
    organization,
    domain,
    hasWitnessEnv,
    transparencyActiveLogId,
  } = parse(output);
  if (
    typeof account !== "string" ||
    !account ||
    typeof organization !== "string" ||
    !organization ||
    typeof domain !== "string" ||
    !domain ||
    (hasWitnessEnv !== undefined && typeof hasWitnessEnv !== "boolean") ||
    (transparencyActiveLogId !== undefined &&
      (typeof transparencyActiveLogId !== "string" || !transparencyActiveLogId))
  )
    throw new Error("Missing configured resource identity.");
  return {
    account,
    organization,
    domain,
    ...(hasWitnessEnv ? { hasWitnessEnv: true } : {}),
    ...(transparencyActiveLogId ? { transparencyActiveLogId } : {}),
  };
}

async function verifyDataAccess(
  run: ResetRun,
  before: Awaited<ReturnType<typeof inventory>>,
  identity: Identity,
) {
  await databaseCheck(run, before.connection, "reachable");
  const transparencyLog = await readTransparencyLogPlan(
    run,
    before.connection,
    identity,
  );
  await emptyBucket(run, before.storage, false);
  return transparencyLog;
}

async function runLocalBuilds(
  run: ResetRun,
  buildCheck: (mode: string, tier?: ResetTier) => Promise<string>,
  siblingTiers: readonly ResetTier[],
) {
  const localBuild = (args: string[]) =>
    run.exec(args, "bounded-command", {}, run.root, "local-build-tail");
  await run.localStep("install-dependencies", () =>
    localBuild(["bun", "install", "--frozen-lockfile"]),
  );
  await run.localStep("transparency-config", async () => {
    await buildCheck("transparency-config");
    for (const sibling of siblingTiers) {
      await buildCheck("transparency-config", sibling);
    }
  });
  await run.localStep("runtime-build", () =>
    localBuild(["bun", "run", "build:runtime"]),
  );
  await run.localStep("devkit-config", () =>
    localBuild([
      "bun",
      "run",
      "--cwd",
      "packages/app-electrobun",
      "prepare:devkit",
    ]),
  );
  await run.localStep("website-readiness", async () => {
    try {
      await buildCheck("website");
    } catch (error) {
      if (run.isInterrupted || error instanceof DescendantCleanupError)
        throw error;
      const detail =
        error instanceof Error
          ? error.message
          : "Website readiness failed; inspect private logs.";
      throw new Error(
        `${detail}\nWebsite readiness failed. For stale/incomplete provenance use the managed capture-artifacts skill before starting a new authorized run.`,
      );
    }
  });
  await run.localStep("web-readiness", () => buildCheck("web"));
}

async function preflight(run: ResetRun, siblingTiers: readonly ResetTier[]) {
  const buildCheck = (mode: string, tier: ResetTier = run.tier) =>
    run.exec(
      ["bash", "scripts/deploy/softReset/softResetPreflight.sh", tier, mode],
      mode === "api" ? "terraform-state" : "bounded-command",
    );
  const { identity, hygiene } = await run.localStep("credentials", async () => {
    refuseOverrides(run);
    for (const sibling of siblingTiers)
      refuseOverrides({ root: run.root, tier: sibling });
    const hygiene = checkResetHygiene(run.root);
    await verifyMergedOriginHead(run);
    const identity = parseCredentialsIdentity(await buildCheck("credentials"));
    for (const sibling of siblingTiers)
      parseCredentialsIdentity(await buildCheck("credentials", sibling));
    return { identity, hygiene };
  });
  await runLocalBuilds(run, buildCheck, siblingTiers);
  const before = await run.step("inventory", async () => {
    const snapshot = await inventory(run, identity);
    recordInventory(run, "before", snapshot);
    await publicHealth(run, snapshot.urls);
    return snapshot;
  });
  await run.step("drift-postgres", async () =>
    bindConnection(
      before,
      (await savedPlan(run, identity, "postgres", "no-op")).json,
    ),
  );
  await run.step("drift-storage", () =>
    savedPlan(run, identity, "storage", "no-op"),
  );
  const transparencyLog = await run.step("data-access", () =>
    verifyDataAccess(run, before, identity),
  );
  const postgres = await run.step("plan-destroy-postgres", () =>
    savedPlan(run, identity, "postgres", "delete"),
  );
  const storage = await run.step("plan-destroy-storage", () =>
    savedPlan(run, identity, "storage", "delete"),
  );
  await run.step("api-readiness", async () => {
    await buildCheck("api");
    for (const sibling of siblingTiers) {
      await buildCheck("worker-secrets", sibling);
    }
  });
  if (transparencyLog.status === "rotate") {
    await run.step("rotate-transparency-log", () =>
      rotateTransparencyLog(run, transparencyLog, async () => {
        await buildCheck("transparency-config");
        return parseCredentialsIdentity(await buildCheck("credentials"));
      }),
    );
  }
  return { identity, before, postgres, storage, hygiene };
}

async function verifyFresh(
  run: ResetRun,
  identity: Identity,
  before: Awaited<ReturnType<typeof inventory>>,
) {
  const snapshot = await inventory(run, identity);
  if (snapshot.database.branch_id === before.database.branch_id)
    throw new Error("Database branch was not replaced.");
  bindConnection(
    snapshot,
    (await savedPlan(run, identity, "postgres", "no-op")).json,
  );
  await databaseCheck(run, snapshot.connection, "empty");
  await emptyBucket(run, snapshot.storage);
  recordInventory(run, "after", snapshot);
  return snapshot;
}

function commandHelpers(run: ResetRun) {
  const helper = (policy: InterruptPolicy, path: string, ...args: string[]) =>
    run.exec([path, run.tier, ...args], policy);
  const teardown = (policy: InterruptPolicy, path: string, ...args: string[]) =>
    run.exec([path, run.tier, ...args], policy, {
      TEARLEADS_TEARDOWN_TIER: run.tier,
    });
  return { helper, teardown };
}

async function replaceDataStacks(
  run: ResetRun,
  identity: Identity,
  before: Awaited<ReturnType<typeof inventory>>,
  postgres: Awaited<ReturnType<typeof savedPlan>>,
  storage: Awaited<ReturnType<typeof savedPlan>>,
) {
  const { helper, teardown } = commandHelpers(run);
  // This existing helper retires DOs/crons and drains for 60s. Never replace
  // it with wrangler delete (which also detaches the custom domain).
  await run.step("maintenance", () =>
    teardown("bounded-command", "packages/api/scripts/deployApiMaintenance.sh"),
  );
  await run.step("recheck-identities", async () => {
    const current = await inventory(run, identity);
    sameInventory(before, current);
    await maintenanceHealth(run, current.urls);
  });
  await run.step("drop-owned", () =>
    teardown("terraform-state", "terraform/scripts/drop-postgres-owned.sh"),
  );
  await run.step("verify-dropped", () =>
    databaseCheck(run, before.connection, "empty"),
  );
  await run.step("destroy-postgres", () =>
    applyPlan(run, "postgres", postgres),
  );
  await run.step("empty-blobs", async () => {
    const current = parse(
      await helper(
        "terraform-state",
        "terraform/scripts/run-storage-stack.sh",
        "output",
        "-json",
        "api_storage",
      ),
    );
    if (JSON.stringify(current) !== JSON.stringify(before.storage))
      throw new Error("Blob credentials/identity changed.");
    await teardown(
      "terraform-state",
      "terraform/scripts/empty-r2-bucket.sh",
      "storage",
    );
    await emptyBucket(run, current);
  });
  await run.step("destroy-storage", () => applyPlan(run, "storage", storage));
  await run.step("create-postgres", async () =>
    applyPlan(
      run,
      "postgres",
      await savedPlan(run, identity, "postgres", "create"),
    ),
  );
  await run.step("create-storage", async () =>
    applyPlan(
      run,
      "storage",
      await savedPlan(run, identity, "storage", "create"),
    ),
  );
  return run.step("verify-fresh", () => verifyFresh(run, identity, before));
}

async function reset(run: ResetRun, siblingTiers: readonly ResetTier[]) {
  const { identity, before, postgres, storage, hygiene } = await preflight(
    run,
    siblingTiers,
  );
  const { helper } = commandHelpers(run);
  const managedCount = (changes: unknown) =>
    Array.isArray(changes)
      ? changes.filter((entry) => object(entry).mode === "managed").length
      : 0;
  recordPlanSummary(
    run,
    before,
    managedCount(postgres.json.resource_changes),
    managedCount(storage.json.resource_changes),
  );
  const after = await replaceDataStacks(
    run,
    identity,
    before,
    postgres,
    storage,
  );
  if (identity.hasWitnessEnv) {
    await run.step("deploy-witness", () =>
      helper("terraform-state", "packages/witness/scripts/deployWitness.sh"),
    );
  }
  await run.step("deploy-api", () =>
    helper("terraform-state", "packages/api/scripts/deployApi.sh"),
  );
  await run.step("verify-api", () =>
    helper("bounded-command", "packages/api/scripts/verifyApi.sh"),
  );
  await run.step("verify-schema", () =>
    databaseCheck(run, after.connection, hygiene.schema),
  );
  await run.step("deploy-app-demo", () =>
    helper("bounded-command", "packages/app-web/scripts/deployAppWeb.sh"),
  );
  await run.step("deploy-website", () =>
    helper(
      "bounded-command",
      "packages/website/scripts/deployWebsite.sh",
      "--skip-terraform",
    ),
  );
  await run.step("verify-public", async () => {
    sameInventory(after, await inventory(run, identity));
    await publicHealth(run, after.urls);
  });
  return { before, after, hygiene };
}

type CliCommand =
  | { readonly status: "preview" }
  | { readonly status: "audit"; readonly tiers: readonly ResetTier[] }
  | { readonly status: "apply"; readonly tiers: readonly ResetTier[] }
  | { readonly status: "invalid" };

function resolveTargetTiers(target: string | undefined): ResetTier[] | null {
  if (target === "prod" || target === "staging") return [target];
  if (target === "both") return ["staging", "prod"];
  return null;
}

function parseCliArgs(args: readonly string[]): CliCommand {
  const [target, mode, flag, phrase] = args;
  const tiers = resolveTargetTiers(target);
  if (args.length === 0) return { status: "preview" };
  if (args.length === 1) {
    if (target === "--help" || target === "-h" || tiers !== null)
      return { status: "preview" };
    if (target === "--audit")
      return { status: "audit", tiers: ["staging", "prod"] };
    return { status: "invalid" };
  }
  if (tiers === null) return { status: "invalid" };
  if (args.length === 2 && mode === "--preview") return { status: "preview" };
  if (args.length === 2 && mode === "--audit")
    return { status: "audit", tiers };
  const expected =
    target === "both"
      ? "RESET staging AND prod APPLICATION DATA"
      : `RESET ${target} APPLICATION DATA`;
  return args.length === 4 &&
    mode === "--apply" &&
    flag === "--confirm" &&
    phrase === expected
    ? { status: "apply", tiers }
    : { status: "invalid" };
}

async function runTierReset(
  root: string,
  tier: ResetTier,
  pinnedSha: string,
  siblingTiers: readonly ResetTier[],
  priorTierCompleted: boolean,
): Promise<{ readonly code: number; readonly sha: string }> {
  let run: ResetRun | undefined;
  let completion: Awaited<ReturnType<typeof reset>> | undefined;
  try {
    run = new ResetRun(root, tier, pinnedSha, priorTierCompleted);
    completion = await reset(run, siblingTiers);
  } catch (error) {
    // Provider stdout/stderr and parse errors stay private, never interpolate
    // their bodies into terminal diagnostics.
    console.error(
      error instanceof SyntaxError
        ? "Invalid provider JSON; inspect private logs."
        : error instanceof Error
          ? error.message
          : "Reset failed.",
    );
  }
  const code = run ? await run.finish(completion !== undefined) : 1;
  if (code === 0 && run && completion) {
    try {
      recordResetSummary(
        run,
        completion.before,
        completion.after,
        completion.hygiene,
      );
    } catch {
      console.error("Writing reset summary failed; inspect run directory.");
      return { code: 1, sha: run.sourceSha };
    }
  }
  return { code, sha: run?.sourceSha ?? pinnedSha };
}

const root = resolve(import.meta.dir, "../../..");
const cli = parseCliArgs(process.argv.slice(2));
switch (cli.status) {
  case "audit":
    try {
      printResetAudit(root, cli.tiers);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Audit failed.");
      process.exitCode = 1;
    }
    break;
  case "apply":
    if (cli.tiers.length > 1) {
      try {
        checkPreResetTiers(root, cli.tiers);
      } catch (error) {
        console.error(error instanceof Error ? error.message : "Reset failed.");
        process.exit(1);
      }
    }
    {
      let pinnedSha = "";
      for (const [index, tier] of cli.tiers.entries()) {
        const siblings = cli.tiers.slice(index + 1);
        const result = await runTierReset(
          root,
          tier,
          pinnedSha,
          siblings,
          index > 0,
        );
        if (result.code !== 0) {
          process.exitCode = result.code;
          break;
        }
        pinnedSha = result.sha;
      }
    }
    break;
  case "preview":
    console.log(`PREVIEW — no credentials loaded and no cloud calls.
Usage: bun run soft-reset [prod|staging|both] [--preview]
       bun run soft-reset [prod|staging|both] --audit
       bun run soft-reset <prod|staging> --apply --confirm "RESET <tier> APPLICATION DATA"
       bun run soft-reset both --apply --confirm "RESET staging AND prod APPLICATION DATA"

Audit heuristic compatibility hygiene, journaled API/SQLite migrations, and overrides.
Require a clean merged revision when origin is configured; verify identities/plans.
Rotate .secrets/<tier> to a fresh transparency log when the live database holds the configured one.
Deploy API maintenance in place, enforce its 60-second drain, and verify 503/DNS.
Drop owned application objects; recreate PostgreSQL and application blob R2.
Deploy witness (when .secrets/<tier>/witness.env exists: Worker + witness domain Terraform).
Deploy API (migrations), verify schema/empty data, deploy app/demo and website.
Verify public health without creating accounts. Record step, plan, and reset summaries.
When resetting both tiers, staging completes through restored service before prod starts.
No native mobile/desktop builds or releases. Hostnames and downloads stay intact.
Pre-cloud local preflight failures (credentials, frozen install, transparency config, local builds) release the lock; fix and rerun (or prod only after staging).
Cloud-phase, interrupted, or descendant-cleanup failures preserve a blocking lock; recovery is manual, never a blind rerun.`);
    break;
  case "invalid":
    console.error(
      'Invalid authorization: use bun run soft-reset <prod|staging> --apply --confirm "RESET <tier> APPLICATION DATA" (or both with "RESET staging AND prod APPLICATION DATA").',
    );
    process.exit(1);
}
