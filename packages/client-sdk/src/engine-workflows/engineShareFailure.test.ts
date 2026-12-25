import { expect, test } from "bun:test";
import {
  GroupShareNameMismatchError,
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
} from "../data/principals/principalMutationJournalRecord";
import { UnverifiedUserIdentityError } from "../data/trustedUserIdentity/admission";
import { EngineRemoteWorkflowError } from "./engineRemoteWorkflowError";
import { shareFailureReason } from "./engineShareFailure";
import { WorkflowTimeoutError } from "./engineWorkflowTimeout";
import { OwnDeviceError } from "./org/engineOrgSigner";

const refusal = (
  errorCode: string | null,
  serverMayHaveCommitted = false,
  status: number | null = null,
) =>
  new EngineRemoteWorkflowError("refused", {
    errorCode,
    operation: "share",
    serverMayHaveCommitted,
    status,
  });

test("each failure that the user can do something about has a reason", () => {
  const reasons = [
    [new UnverifiedUserIdentityError("user-bob"), "unverified_recipient"],
    [new GroupShareNameMismatchError("other name"), "other_group_name"],
    [new OwnDeviceError("removed"), "own_device"],
    [refusal("device_removed"), "own_device"],
    [refusal("enrollment_required"), "own_device"],
    [refusal("folder_key_not_renewed"), "folder_key_not_renewed"],
    [refusal("payment_required"), "payment_required"],
    [new PendingPrincipalMutationError(), "saved_change"],
    [new PrincipalMutationOutcomeUnknownError(), "unanswered"],
    [new WorkflowTimeoutError("share", 1000), "unanswered"],
    [refusal(null, true), "unanswered"],
    [refusal(null, true, 503), "unanswered"],
  ] as const;
  for (const [error, reason] of reasons) {
    expect(shareFailureReason(error)).toBe(reason);
  }
});

test("the server's own reason comes before a missing answer to an earlier request", () => {
  expect(shareFailureReason(refusal("payment_required", true))).toBe(
    "payment_required",
  );
});

test("any other failure is only logged", () => {
  // The last one came after the folder got a new key, which the server has.
  const failures = [
    refusal(null),
    refusal("not_found"),
    new Error("x"),
    refusal("forbidden", true, 403),
  ];
  for (const error of failures) expect(shareFailureReason(error)).toBeNull();
});
