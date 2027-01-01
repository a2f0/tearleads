import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  expectDriftSurvivesReset,
  expectLastStep,
  expectRefusedDrift,
  expectStepSucceeded,
  hasCalledScript,
  type SoftResetFixture,
  withSoftResetFixture,
  writePlanDrift,
  writeRootFile,
} from "./softReset.testUtils";
import {
  bucketLocationDrift,
  tokenModifiedOnDrift,
} from "./softResetDrift.testUtils";

const phases = ["storage-no-op", "storage-delete", "storage-create"];

function benignDrift(f: SoftResetFixture) {
  writePlanDrift(f, phases, [bucketLocationDrift(), tokenModifiedOnDrift()]);
}

test.each([
  [
    "variables",
    ["variables", "cloudflare_account_id", "value"],
    "b".repeat(32),
    "Unexpected plan variables.",
  ],
  [
    "address",
    ["resource_changes", 0, "address"],
    "cloudflare_r2_bucket.downloads",
    "Plan actions/resource scope mismatch.",
  ],
  [
    "action",
    ["resource_changes", 0, "change", "actions"],
    ["update"],
    "Plan actions/resource scope mismatch.",
  ],
  [
    "account",
    ["resource_changes", 0, "change", "before", "account_id"],
    "b".repeat(32),
    "Plan identity mismatch",
  ],
  [
    "bucket",
    ["resource_changes", 0, "change", "before", "name"],
    "tearleads-blobs-other",
    "Plan identity mismatch",
  ],
  [
    "token",
    ["resource_changes", 4, "change", "before", "policies", 0, "resources"],
    JSON.stringify({ "com.cloudflare.edge.r2.bucket.foreign": "*" }),
    "Unexpected blob token scope.",
  ],
])(
  "storage plan %s guard remains mandatory alongside benign drift",
  (_name, path, value, diagnostic) => {
    withSoftResetFixture((f) => {
      benignDrift(f);
      writeRootFile(
        f,
        "plan-mutation.json",
        JSON.stringify({ file: "storage-delete.tfplan", path, value }),
      );
      const result = f.run();
      expect(result.exitCode, result.stderr.toString()).toBe(1);
      expect(result.stderr.toString()).toContain(String(diagnostic));
      expectStepSucceeded(f.records().record.steps, "plan-destroy-postgres");
      expectLastStep(f, "plan-destroy-storage", "failed");
      expect(existsSync(join(f.root, "maintenance-complete"))).toBe(false);
      expect(f.calls().some((call) => call[2] === "apply")).toBe(false);
    });
  },
  30_000,
);

test.each([
  ["during", "drift-storage", "Saved plan changed during inspection."],
  ["after", "destroy-storage", "Saved plan changed after inspection."],
])(
  "storage saved bytes remain bound %s inspection alongside benign drift",
  (when, label, diagnostic) => {
    withSoftResetFixture((f) => {
      benignDrift(f);
      writeRootFile(f, `change-storage-plan-${when}-show`);
      const result = f.run();
      expect(result.exitCode, result.stderr.toString()).toBe(1);
      expect(result.stderr.toString()).toContain(String(diagnostic));
      expectLastStep(f, label, "failed");
      expect(existsSync(join(f.root, "maintenance-complete"))).toBe(
        when === "after",
      );
      expect(existsSync(join(f.root, "postgres-destroyed"))).toBe(
        when === "after",
      );
      expect(existsSync(join(f.root, "storage-destroyed"))).toBe(false);
      expect(hasCalledScript(f, "deployApi.sh")).toBe(false);
    });
  },
  30_000,
);

test.each([
  ["storage-no-op", "drift-storage", "drift-postgres", "location", "WNAM"],
  [
    "storage-delete",
    "plan-destroy-storage",
    "plan-destroy-postgres",
    "id",
    "foreign-id",
  ],
  [
    "storage-create",
    "create-storage",
    "create-postgres",
    "policy",
    { allow: false },
  ],
  // The existing post-recreation plan is PostgreSQL: bucket drift must not
  // acquire the storage exception there, even when its location is harmless.
  [
    "postgres-no-op-recreated",
    "verify-fresh",
    "create-storage",
    "location",
    "ENAM",
  ],
] as const)(
  "%s refuses bucket drift before the next effect",
  (phase, label, completed, key, value) => {
    withSoftResetFixture((f) => {
      const drift = bucketLocationDrift();
      drift.change.after[key] = value;
      writePlanDrift(f, [phase], [drift]);
      const result = f.run();
      const { record } = expectRefusedDrift(f, result, label);
      expectStepSucceeded(record.steps, completed);
      const recreated = phase === "postgres-no-op-recreated";
      const creating = phase === "storage-create";
      expect(existsSync(join(f.root, "maintenance-complete"))).toBe(
        creating || recreated,
      );
      expect(existsSync(join(f.root, "storage-destroyed"))).toBe(
        creating || recreated,
      );
      expect(existsSync(join(f.root, "postgres-created"))).toBe(
        creating || recreated,
      );
      expect(existsSync(join(f.root, "storage-created"))).toBe(recreated);
    });
  },
  30_000,
);

test.each(["prod", "staging"] as const)(
  "%s bucket location casing survives all inspected storage plans",
  (tier) => {
    withSoftResetFixture((f) => {
      const drift = [bucketLocationDrift(tier), tokenModifiedOnDrift(tier)];
      const plans = expectDriftSurvivesReset(f, {
        phases,
        drift,
        phasePrefix: "storage-",
        succeededSteps: [
          "drift-storage",
          "plan-destroy-storage",
          "create-storage",
          "verify-fresh",
        ],
      });
      expect(
        plans.map((plan) =>
          plan.actions.map((change: { actions: string[] }) => change.actions),
        ),
      ).toEqual(
        ["no-op", "delete", "create"].map((action) =>
          Array.from({ length: 5 }, () => [action]),
        ),
      );
      // verify-fresh currently inspects PostgreSQL, not another storage plan.
      // Successful completion does not establish a post-recreation R2 drift check.
    }, tier);
  },
  30_000,
);
