import { expect, test } from "bun:test";
import {
  idlePurgeRecoveryState,
  isPurgeRecoveryPersistencePending,
  isPurgeRecoveryRunning,
  purgeRecoveryError,
  purgeRecoveryTarget,
  type RecoveryTarget,
  transitionPurgeRecovery,
} from "./purgeRecoveryMachine";

const SCOPE = "user-1:org-purged";
const TARGET: RecoveryTarget = {
  containerId: "replacement-root",
  organizationId: "replacement-org",
};

test("transitions through preparing, awaiting-billing, finalizing, and completed", () => {
  const idle = idlePurgeRecoveryState(SCOPE);
  expect(isPurgeRecoveryRunning(idle)).toBe(false);

  const preparing = transitionPurgeRecovery(idle, {
    billingReady: false,
    scopeKey: SCOPE,
    type: "start",
  });
  expect(preparing.status).toBe("preparing");
  expect(isPurgeRecoveryRunning(preparing)).toBe(true);

  const awaiting = transitionPurgeRecovery(preparing, {
    scopeKey: SCOPE,
    target: TARGET,
    type: "billing-required",
  });
  expect(awaiting.status).toBe("awaiting-billing");
  expect(isPurgeRecoveryRunning(awaiting)).toBe(false);
  expect(purgeRecoveryTarget(awaiting)).toBe(TARGET);

  const finalizing = transitionPurgeRecovery(awaiting, {
    billingReady: true,
    scopeKey: SCOPE,
    type: "start",
  });
  expect(finalizing.status).toBe("finalizing");
  expect(isPurgeRecoveryRunning(finalizing)).toBe(true);
  expect(isPurgeRecoveryPersistencePending(finalizing)).toBe(false);

  const persisting = transitionPurgeRecovery(finalizing, {
    scopeKey: SCOPE,
    target: { ...TARGET },
    type: "persistence-pending",
  });
  expect(persisting.status).toBe("finalizing");
  expect(isPurgeRecoveryPersistencePending(persisting)).toBe(true);
  expect(purgeRecoveryTarget(persisting)).toBe(TARGET);

  const completed = transitionPurgeRecovery(persisting, {
    scopeKey: SCOPE,
    type: "completed",
  });
  expect(completed.status).toBe("idle");
  expect(purgeRecoveryTarget(completed)).toBeNull();
});

test("preserves target reference and stays awaiting-billing across unpaid retries", () => {
  const awaiting = transitionPurgeRecovery(idlePurgeRecoveryState(SCOPE), {
    scopeKey: SCOPE,
    target: TARGET,
    type: "billing-required",
  });
  const checking = transitionPurgeRecovery(awaiting, {
    billingReady: false,
    scopeKey: SCOPE,
    type: "start",
  });
  expect(checking.status).toBe("awaiting-billing");
  expect(isPurgeRecoveryRunning(checking)).toBe(true);
  expect(purgeRecoveryTarget(checking)).toBe(TARGET);

  const stillAwaiting = transitionPurgeRecovery(checking, {
    scopeKey: SCOPE,
    target: {
      containerId: TARGET.containerId,
      organizationId: TARGET.organizationId,
    },
    type: "billing-required",
  });
  expect(stillAwaiting.status).toBe("awaiting-billing");
  expect(isPurgeRecoveryRunning(stillAwaiting)).toBe(false);
  expect(purgeRecoveryTarget(stillAwaiting)).toBe(TARGET);
  expect(
    transitionPurgeRecovery(stillAwaiting, {
      scopeKey: SCOPE,
      target: { ...TARGET },
      type: "billing-required",
    }),
  ).toBe(stillAwaiting);
});

test("retains persistence-pending recovery target across failure and retry", () => {
  const persisting = transitionPurgeRecovery(idlePurgeRecoveryState(SCOPE), {
    scopeKey: SCOPE,
    target: TARGET,
    type: "persistence-pending",
  });
  const failed = transitionPurgeRecovery(persisting, {
    error: "Could not continue recovery.",
    persistencePending: true,
    scopeKey: SCOPE,
    target: { ...TARGET },
    type: "failed",
  });
  expect(failed.status).toBe("failed");
  expect(purgeRecoveryError(failed)).toBe("Could not continue recovery.");
  expect(isPurgeRecoveryPersistencePending(failed)).toBe(true);
  expect(purgeRecoveryTarget(failed)).toBe(TARGET);

  const retrying = transitionPurgeRecovery(failed, {
    billingReady: false,
    scopeKey: SCOPE,
    type: "start",
  });
  expect(retrying.status).toBe("finalizing");
  expect(isPurgeRecoveryPersistencePending(retrying)).toBe(true);
  expect(purgeRecoveryTarget(retrying)).toBe(TARGET);
});

test("aborted and reset return cleanly to non-running states", () => {
  const preparing = transitionPurgeRecovery(idlePurgeRecoveryState(SCOPE), {
    billingReady: false,
    scopeKey: SCOPE,
    type: "start",
  });
  expect(
    transitionPurgeRecovery(preparing, { scopeKey: SCOPE, type: "aborted" })
      .status,
  ).toBe("idle");

  const awaiting = transitionPurgeRecovery(preparing, {
    scopeKey: SCOPE,
    target: TARGET,
    type: "billing-required",
  });
  const checking = transitionPurgeRecovery(awaiting, {
    billingReady: false,
    scopeKey: SCOPE,
    type: "start",
  });
  const abortedCheck = transitionPurgeRecovery(checking, {
    scopeKey: SCOPE,
    type: "aborted",
  });
  expect(abortedCheck.status).toBe("awaiting-billing");
  expect(isPurgeRecoveryRunning(abortedCheck)).toBe(false);

  const reset = transitionPurgeRecovery(awaiting, {
    scopeKey: "user-2:org-2",
    type: "reset",
  });
  expect(reset).toEqual({ scopeKey: "user-2:org-2", status: "idle" });
});
