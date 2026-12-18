import { expect, test } from "bun:test";
import { join } from "node:path";
import { ENGINE_WORKFLOW_POLICIES } from "../sqlite/engine-worker/coLocatedRustEngineWorkflowPolicies";
import type { EngineClientCommand } from "./engineClientTypes";
import { workflowPolicyOf } from "./engineWorkflowPolicy";

const ENGINE_TABLE = join(
  import.meta.dir,
  "../../../core/crates/tearleads-engine-wasm/workflow-policies.json",
);

test("every workflow runs as the engine's own table says", async () => {
  const engineTable: Record<string, Record<string, string>> = await Bun.file(
    ENGINE_TABLE,
  ).json();
  const { containerDeletePurge, sync, ...operations } = engineTable;
  expect<unknown>(ENGINE_WORKFLOW_POLICIES).toEqual(operations);

  for (const [method, policy] of Object.entries(sync ?? {})) {
    const command = { method } as EngineClientCommand;
    expect([method, workflowPolicyOf(command)]).toEqual([method, policy]);
  }
  for (const method of Object.keys(containerDeletePurge ?? {})) {
    const command = { method } as EngineClientCommand;
    expect<string | undefined>(workflowPolicyOf(command)).toBe(
      containerDeletePurge?.[method],
    );
  }
});

test("a command's policy follows the operation it names", () => {
  const policy = (method: string, input: Record<string, unknown>) =>
    workflowPolicyOf({ input, method } as unknown as EngineClientCommand);
  expect(
    policy("remoteAuthWorkflow", { operation: "startDevicePairing" }),
  ).toBe("concurrent");
  expect(policy("remoteAuthWorkflow", { operation: "login" })).toBe(
    "exclusive",
  );
  expect(policy("remoteAuthWorkflow", { operation: "logout" })).toBe("preempt");
  expect(
    policy("remoteAuthWorkflow", { operation: "exportPairingSession" }),
  ).toBe("local");
  expect(policy("remoteBillingWorkflow", { action: "getStatus" })).toBe(
    "concurrent",
  );
  expect(policy("remoteBillingWorkflow", { action: "startTrial" })).toBe(
    "exclusive",
  );
  // An operation that only a newer engine knows must not run beside others.
  expect(policy("remoteAuthWorkflow", { operation: "notYetKnown" })).toBe(
    "exclusive",
  );
  expect(policy("remoteBillingWorkflow", { action: "toString" })).toBe(
    "exclusive",
  );
});
