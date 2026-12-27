import { expect, test } from "bun:test";
import type {
  AccountDeletionStatus,
  DeleteAccountResult,
} from "@tearleads/client-sdk/engine-workflows";
import {
  canProceedWithAccountDeletion,
  type DeleteAccountEvent,
  type DeleteAccountState,
  INITIAL_DELETE_ACCOUNT_STATE,
  isDeleteAccountBusy,
  transitionDeleteAccount,
} from "./deleteAccountMachine";

const DELETABLE_STATUS: AccountDeletionStatus = {
  blockingSharedOrganizations: [],
  canDelete: true,
  defaultOrganizationId: "org-personal",
  isRootOperator: false,
  leavingSharedOrganizationIds: ["org-shared-1"],
  personalBilling: {
    canCancelDirectly: true,
    currentPeriodEndsAt: "2027-01-15T00:00:00.000Z",
    hasActiveNativeSubscription: false,
    status: "active",
    subscriptionSource: "stripe",
  },
  requiresTwoFactor: false,
};

const NATIVE_BILLING_STATUS: AccountDeletionStatus = {
  ...DELETABLE_STATUS,
  personalBilling: {
    canCancelDirectly: false,
    currentPeriodEndsAt: "2027-01-15T00:00:00.000Z",
    hasActiveNativeSubscription: true,
    status: "active",
    subscriptionSource: "native",
  },
};

const BLOCKED_STATUS: AccountDeletionStatus = {
  ...DELETABLE_STATUS,
  blockingSharedOrganizations: [
    {
      hasActiveBilling: true,
      memberCount: 3,
      organizationId: "org-shared-blocked",
    },
  ],
  canDelete: false,
};

const DELETE_RESULT: DeleteAccountResult = {
  deleted: true,
  deletedAt: "2026-12-27T04:00:00.000Z",
  disabledSharedOrganizationIds: ["org-shared-1"],
  personalOrganizationId: "org-personal",
  personalOrganizationPurged: true,
  stripeSubscriptionCancelled: true,
};

function run(
  events: readonly DeleteAccountEvent[],
  from: DeleteAccountState = INITIAL_DELETE_ACCOUNT_STATE,
): DeleteAccountState {
  return events.reduce(transitionDeleteAccount, from);
}

test("happy path transitions from signed-out through loading, ready, deleting, cleaning-local, and deleted", () => {
  const ready = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
  ]);
  expect(ready).toEqual({
    acknowledgedNativeSubscription: false,
    actionError: null,
    confirmationOpen: false,
    deletionStatus: DELETABLE_STATUS,
    status: "ready",
  });

  const deleting = run(
    [
      { type: "open-confirmation" },
      {
        requestId: 2,
        signingFingerprint: "fp-1",
        type: "delete-started",
        wasLastIdentity: true,
      },
    ],
    ready,
  );
  expect(deleting.status).toBe("deleting");
  expect(isDeleteAccountBusy(deleting)).toBe(true);

  const cleaning = run(
    [
      // Auth clears mid-delete; signed-out must be ignored during active deletion.
      { type: "signed-out" },
      { requestId: 2, result: DELETE_RESULT, type: "delete-succeeded" },
    ],
    deleting,
  );
  expect(cleaning).toEqual({
    requestId: 2,
    result: DELETE_RESULT,
    signingFingerprint: "fp-1",
    status: "cleaning-local",
    wasLastIdentity: true,
  });
  expect(isDeleteAccountBusy(cleaning)).toBe(true);

  const deleted = run(
    [
      { type: "signed-out" },
      { requestId: 2, type: "local-cleanup-succeeded", warnings: [] },
    ],
    cleaning,
  );
  expect(deleted).toEqual({
    result: DELETE_RESULT,
    status: "deleted",
    warnings: [],
    wasLastIdentity: true,
  });
  expect(isDeleteAccountBusy(deleted)).toBe(false);

  // Receipt stays visible after signed-out until explicitly reset.
  expect(run([{ type: "signed-out" }], deleted)).toBe(deleted);
  expect(run([{ type: "reset" }], deleted)).toEqual(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
});

test("stale requestIds cannot overwrite newer loads or failures", () => {
  const loadingSecond = run([
    { requestId: 1, type: "load-started" },
    { requestId: 2, type: "load-started" },
  ]);

  expect(
    run(
      [
        {
          deletionStatus: DELETABLE_STATUS,
          requestId: 1,
          type: "load-succeeded",
        },
        { message: "stale failure", requestId: 1, type: "load-failed" },
      ],
      loadingSecond,
    ),
  ).toBe(loadingSecond);

  const ready = run(
    [
      {
        deletionStatus: DELETABLE_STATUS,
        requestId: 2,
        type: "load-succeeded",
      },
    ],
    loadingSecond,
  );
  expect(ready.status).toBe("ready");
});

test("blocked and unacknowledged native-subscription accounts cannot open confirmation or start deletion", () => {
  expect(canProceedWithAccountDeletion(BLOCKED_STATUS, false)).toBe(false);
  expect(canProceedWithAccountDeletion(NATIVE_BILLING_STATUS, false)).toBe(
    false,
  );
  expect(canProceedWithAccountDeletion(NATIVE_BILLING_STATUS, true)).toBe(true);

  const blocked = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: BLOCKED_STATUS, requestId: 1, type: "load-succeeded" },
  ]);
  expect(run([{ type: "open-confirmation" }], blocked)).toBe(blocked);

  const nativeReady = run([
    { requestId: 1, type: "load-started" },
    {
      deletionStatus: NATIVE_BILLING_STATUS,
      requestId: 1,
      type: "load-succeeded",
    },
  ]);
  expect(run([{ type: "open-confirmation" }], nativeReady)).toBe(nativeReady);

  const acknowledgedAndOpen = run(
    [
      { acknowledged: true, type: "toggle-native-acknowledgement" },
      { type: "open-confirmation" },
    ],
    nativeReady,
  );
  expect(acknowledgedAndOpen).toMatchObject({
    acknowledgedNativeSubscription: true,
    confirmationOpen: true,
    status: "ready",
  });
});

test("delete-started is ignored unless confirmation is open and never double-submits", () => {
  const readyClosed = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
  ]);
  expect(
    run(
      [
        {
          requestId: 2,
          signingFingerprint: "fp-1",
          type: "delete-started",
          wasLastIdentity: true,
        },
      ],
      readyClosed,
    ),
  ).toBe(readyClosed);

  const deleting = run(
    [
      { type: "open-confirmation" },
      {
        requestId: 2,
        signingFingerprint: "fp-1",
        type: "delete-started",
        wasLastIdentity: true,
      },
    ],
    readyClosed,
  );
  // Second submit and load-started are ignored while deleting is in flight.
  expect(
    run(
      [
        {
          requestId: 3,
          signingFingerprint: "fp-1",
          type: "delete-started",
          wasLastIdentity: true,
        },
        { requestId: 4, type: "load-started" },
      ],
      deleting,
    ),
  ).toBe(deleting);
});

test("delete-failed can keep confirmation open and enable two-factor input when newly required", () => {
  const deleting = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
    { type: "open-confirmation" },
    {
      requestId: 2,
      signingFingerprint: "fp-1",
      type: "delete-started",
      wasLastIdentity: true,
    },
  ]);

  const retriable = run(
    [
      {
        keepConfirmationOpen: true,
        message: "Enter a two-factor code.",
        requestId: 2,
        requireTwoFactor: true,
        type: "delete-failed",
      },
    ],
    deleting,
  );
  expect(retriable).toEqual({
    acknowledgedNativeSubscription: false,
    actionError: "Enter a two-factor code.",
    confirmationOpen: true,
    deletionStatus: { ...DELETABLE_STATUS, requiresTwoFactor: true },
    status: "ready",
  });
});

test("local cleanup failure preserves server deletion result and retries without re-entering deleting", () => {
  const failedCleanup = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
    { type: "open-confirmation" },
    {
      requestId: 2,
      signingFingerprint: "fp-1",
      type: "delete-started",
      wasLastIdentity: false,
    },
    { requestId: 2, result: DELETE_RESULT, type: "delete-succeeded" },
    {
      message: "Database busy",
      requestId: 2,
      type: "local-cleanup-failed",
    },
  ]);

  expect(failedCleanup).toEqual({
    message: "Database busy",
    result: DELETE_RESULT,
    signingFingerprint: "fp-1",
    status: "local-cleanup-failed",
    wasLastIdentity: false,
  });

  // signed-out and load-started are ignored so the user cannot lose retry state.
  expect(
    run(
      [{ type: "signed-out" }, { requestId: 3, type: "load-started" }],
      failedCleanup,
    ),
  ).toBe(failedCleanup);

  const retrying = run(
    [{ requestId: 4, type: "retry-local-cleanup" }],
    failedCleanup,
  );
  expect(retrying).toEqual({
    requestId: 4,
    result: DELETE_RESULT,
    signingFingerprint: "fp-1",
    status: "cleaning-local",
    wasLastIdentity: false,
  });

  const finished = run(
    [
      {
        requestId: 4,
        type: "local-cleanup-succeeded",
        warnings: ["Cache warning"],
      },
    ],
    retrying,
  );
  expect(finished).toEqual({
    result: DELETE_RESULT,
    status: "deleted",
    warnings: ["Cache warning"],
    wasLastIdentity: false,
  });
});
