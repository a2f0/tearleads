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
import type { InterruptPolicy } from "./softResetProcessState";
import { LOCAL_ONLY_STEP, ResetRun, refuseOverrides } from "./softResetRuntime";

async function preflight(run: ResetRun) {
  const buildCheck = (mode: string) =>
    run.exec(
      [
        "bash",
        "scripts/deploy/softReset/softResetPreflight.sh",
        run.tier,
        mode,
      ],
      mode === "api" ? "terraform-state" : "bounded-command",
    );
  const { identity, hygiene } = await run.step(LOCAL_ONLY_STEP, async () => {
    refuseOverrides(run);
    const hygiene = checkResetHygiene(run.root);
    await verifyMergedOriginHead(run);
    const { account, organization, domain } = parse(
      await buildCheck("credentials"),
    );
    if (
      typeof account !== "string" ||
      !account ||
      typeof organization !== "string" ||
      !organization ||
      typeof domain !== "string" ||
      !domain
    )
      throw new Error("Missing configured resource identity.");
    return { identity: { account, organization, domain }, hygiene };
  });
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
  await run.step("data-access", async () => {
    await databaseCheck(run, before.connection, "reachable");
    await emptyBucket(run, before.storage, false);
  });
  const postgres = await run.step("plan-destroy-postgres", () =>
    savedPlan(run, identity, "postgres", "delete"),
  );
  const storage = await run.step("plan-destroy-storage", () =>
    savedPlan(run, identity, "storage", "delete"),
  );
  await run.step("runtime-build", () =>
    run.exec(["bun", "run", "build:runtime"], "bounded-command"),
  );
  await run.step("devkit-config", () =>
    run.exec(
      ["bun", "run", "--cwd", "packages/app-electrobun", "prepare:devkit"],
      "bounded-command",
    ),
  );
  await run.step("website-readiness", async () => {
    try {
      await buildCheck("website");
    } catch {
      throw new Error(
        "Website readiness failed; inspect private logs. For stale/incomplete provenance use the managed take-screenshots skill before starting a new authorized run.",
      );
    }
  });
  await run.step("web-readiness", () => buildCheck("web"));
  await run.step("api-readiness", () => buildCheck("api"));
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
  // This existing helper retires DOs/crons and drains for 930s. Never replace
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

async function reset(run: ResetRun) {
  const { identity, before, postgres, storage, hygiene } = await preflight(run);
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
    recordResetSummary(run, before, after, hygiene);
  });
}

async function runTierReset(root: string, tier: ResetTier): Promise<number> {
  let run: ResetRun | undefined;
  let success = false;
  try {
    run = new ResetRun(root, tier);
    await reset(run);
    success = true;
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
  return run ? await run.finish(success) : 1;
}

const root = resolve(import.meta.dir, "../../..");
const args = process.argv.slice(2);
const target = args[0];
const validTarget =
  target === "prod" || target === "staging" || target === "both";
const preview =
  args.length === 0 ||
  (args.length === 1 && ["--help", "-h"].includes(target ?? "")) ||
  (validTarget &&
    (args.length === 1 || (args.length === 2 && args[1] === "--preview")));
const audit =
  (args.length === 1 && target === "--audit") ||
  (validTarget && args.length === 2 && args[1] === "--audit");
const expectedConfirmation =
  target === "both"
    ? "RESET staging AND prod APPLICATION DATA"
    : target === "prod" || target === "staging"
      ? `RESET ${target} APPLICATION DATA`
      : null;
const apply =
  expectedConfirmation !== null &&
  args.length === 4 &&
  args[1] === "--apply" &&
  args[2] === "--confirm" &&
  args[3] === expectedConfirmation;

if (!preview && !audit && !apply) {
  console.error(
    'Invalid authorization: use bun run soft-reset <prod|staging> --apply --confirm "RESET <tier> APPLICATION DATA" (or both with "RESET staging AND prod APPLICATION DATA").',
  );
  process.exit(1);
}
if (audit) {
  const tiers: ResetTier[] =
    target === "prod" || target === "staging" ? [target] : ["staging", "prod"];
  try {
    printResetAudit(root, tiers);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Audit failed.");
    process.exitCode = 1;
  }
} else if (apply && validTarget) {
  const tiers: ResetTier[] = target === "both" ? ["staging", "prod"] : [target];
  for (const tier of tiers) {
    const code = await runTierReset(root, tier);
    if (code !== 0) {
      process.exitCode = code;
      break;
    }
  }
} else
  console.log(`PREVIEW — no credentials loaded and no cloud calls.
Usage: bun run soft-reset [prod|staging|both] [--preview]
       bun run soft-reset [prod|staging|both] --audit
       bun run soft-reset <prod|staging> --apply --confirm "RESET <tier> APPLICATION DATA"
       bun run soft-reset both --apply --confirm "RESET staging AND prod APPLICATION DATA"

Audit compatibility hygiene, append-only API/SQLite migrations, and overrides.
Require a clean merged revision when origin is configured; verify identities/plans.
Deploy API maintenance in place, enforce its 930-second drain, and verify 503/DNS.
Drop owned application objects; recreate PostgreSQL and application blob R2.
Deploy API (migrations), verify schema/empty data, deploy app/demo and website.
Verify public health without creating accounts. Record step, plan, and reset summaries.
When resetting both tiers, staging completes through restored service before prod starts.
No native mobile/desktop builds or releases. Hostnames and downloads stay intact.
A credentials failure releases the lock; fix it and rerun. Later failures
preserve a blocking lock; recovery is manual, never a blind rerun.`);
