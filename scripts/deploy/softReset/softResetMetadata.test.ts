import { expect, test } from "bun:test";
import {
  expectDriftSurvivesReset,
  expectLastStep,
  expectRefusedDrift,
  hasCalledScript,
  withSoftResetFixture,
  writePlanDrift,
  writeRootFile,
} from "./softReset.testUtils";
import { metadataDrift } from "./softResetDrift.testUtils";
import { object } from "./softResetPlans";

const phases = [
  "postgres-no-op",
  "postgres-delete",
  "postgres-create",
  "postgres-no-op-recreated",
];

test.each([
  ["prod", false],
  ["staging", false],
  ["prod", true],
  ["staging", true],
] as const)(
  "%s metadata-only observations (schemaOnly=%j) survive every inspected plan and fresh verification",
  (tier, schemaOnly) => {
    withSoftResetFixture((f) => {
      const branch = metadataDrift("main_protection", tier);
      if (schemaOnly) {
        branch.change.after = structuredClone(branch.change.before);
        Object.assign(object(branch.change.after.api_data), {
          stale_schema: "true",
        });
        branch.change.after.api_response = JSON.stringify({
          ...JSON.parse(String(branch.change.before.api_response)),
          stale_schema: true,
        });
      }
      const drift = schemaOnly
        ? [branch]
        : [metadataDrift("database", tier), branch];
      const plans = expectDriftSurvivesReset(f, {
        phases,
        drift,
        phasePrefix: "postgres-",
        succeededSteps: [
          "drift-postgres",
          "plan-destroy-postgres",
          "create-postgres",
          "verify-fresh",
        ],
      });
      expect(
        plans[0].actions.map((change: { actions: string[] }) => change.actions),
      ).toEqual(Array.from({ length: 5 }, () => ["no-op"]));
      expect(f.calls().filter((call) => call[2] === "apply")).toHaveLength(4);
    }, tier);
  },
  30_000,
);

test.each([
  ["postgres-no-op", "drift-postgres", "database", "api_response", 0],
  [
    "postgres-delete",
    "plan-destroy-postgres",
    "main_protection",
    "api_data",
    0,
  ],
  ["postgres-create", "create-postgres", "database", "api_data", 2],
  [
    "postgres-no-op-recreated",
    "verify-fresh",
    "main_protection",
    "api_response",
    4,
  ],
] as const)(
  "%s refuses real observation drift before the next effect",
  (phase, label, name, representation, applied) => {
    withSoftResetFixture((f) => {
      const drift = metadataDrift(name);
      if (representation === "api_data")
        Object.assign(object(drift.change.after[representation]), {
          deletion_protected: "false",
        });
      else {
        const response = JSON.parse(String(drift.change.after[representation]));
        response.deletion_protected = false;
        drift.change.after[representation] = JSON.stringify(response);
      }
      writePlanDrift(f, [phase], [drift]);
      const result = f.run();
      expectRefusedDrift(f, result, label);
      expect(f.calls().filter((call) => call[2] === "apply")).toHaveLength(
        applied,
      );
      if (applied === 0)
        expect(hasCalledScript(f, "deployApiMaintenance.sh")).toBe(false);
    });
  },
  30_000,
);

test.each([
  [
    "bad-plan",
    "plan-destroy-postgres",
    "Plan actions/resource scope mismatch.",
  ],
  ["wrong-create", "create-postgres", "Plan identity mismatch"],
] as const)(
  "%s remains forbidden alongside harmless metadata drift",
  (fault, label, diagnostic) => {
    withSoftResetFixture((f) => {
      writeRootFile(f, fault);
      writePlanDrift(f, phases, [metadataDrift("database")]);
      const result = f.run();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(diagnostic);
      expectLastStep(f, label, "failed");
      expect(hasCalledScript(f, "deployApi.sh")).toBe(false);
    });
  },
  30_000,
);
