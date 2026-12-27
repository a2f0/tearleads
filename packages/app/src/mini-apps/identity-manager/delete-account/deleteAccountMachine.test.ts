import { expect, test } from "bun:test";
import {
  AccountDeletionRequestError,
  type AccountDeletionStatus,
  type DeleteAccountResult,
} from "@tearleads/client-sdk/engine-workflows";
import {
  classifyAccountDeletionError,
  describeAccountDeletionLoadError,
  getOrCreateDeleteAccountStore,
} from "./deleteAccountErrors";
import {
  canProceedWithAccountDeletion,
  type DeleteAccountEvent,
  type DeleteAccountState,
  INITIAL_DELETE_ACCOUNT_STATE,
  isDeleteAccountLocked,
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
      { requestId: 2, signingFingerprint: "fp-1", type: "delete-started" },
    ],
    ready,
  );
  expect(deleting.status).toBe("deleting");
  expect(isDeleteAccountLocked(deleting)).toBe(true);

  const cleaning = run(
    [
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
  });
  expect(isDeleteAccountLocked(cleaning)).toBe(true);

  const deleted = run(
    [
      { type: "signed-out" },
      {
        requestId: 2,
        type: "local-cleanup-succeeded",
        warnings: [],
        wasLastIdentity: true,
      },
    ],
    cleaning,
  );
  expect(deleted).toEqual({
    result: DELETE_RESULT,
    status: "deleted",
    warnings: [],
    wasLastIdentity: true,
  });
  expect(isDeleteAccountLocked(deleted)).toBe(false);

  expect(run([{ type: "signed-out" }], deleted)).toBe(deleted);
  expect(run([{ type: "reset" }], deleted)).toEqual(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
});

test("signed-out during deleting replays on definite delete-failed instead of stranding in ready", () => {
  const deleting = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
    { type: "open-confirmation" },
    { requestId: 2, signingFingerprint: "fp-1", type: "delete-started" },
  ]);

  const signedOutMidDelete = run([{ type: "signed-out" }], deleting);
  expect(signedOutMidDelete).toMatchObject({
    signedOutDuringDelete: true,
    status: "deleting",
  });

  const settled = run(
    [
      {
        keepConfirmationOpen: true,
        message: "Invalid code",
        requestId: 2,
        type: "delete-failed",
      },
    ],
    signedOutMidDelete,
  );
  expect(settled).toEqual(INITIAL_DELETE_ACCOUNT_STATE);
});

test("load-started carries pendingActionError into ready on load-succeeded", () => {
  const ready = run([
    {
      pendingActionError: "Transfer administration first.",
      requestId: 3,
      type: "load-started",
    },
    { deletionStatus: BLOCKED_STATUS, requestId: 3, type: "load-succeeded" },
  ]);
  expect(ready).toEqual({
    acknowledgedNativeSubscription: false,
    actionError: "Transfer administration first.",
    confirmationOpen: false,
    deletionStatus: BLOCKED_STATUS,
    status: "ready",
  });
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

test("outcome-unknown stays locked, ignores sign-out, and resolves to cleaning-local, reloading, or signed-out", () => {
  const unknown = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
    { type: "open-confirmation" },
    { requestId: 2, signingFingerprint: "fp-1", type: "delete-started" },
    {
      message: "Connection dropped.",
      requestId: 2,
      type: "delete-outcome-unknown",
    },
  ]);
  expect(unknown.status).toBe("outcome-unknown");
  expect(isDeleteAccountLocked(unknown)).toBe(true);
  expect(run([{ type: "signed-out" }], unknown)).toBe(unknown);

  const confirmed = run(
    [
      { requestId: 3, type: "check-outcome-started" },
      {
        requestId: 3,
        result: DELETE_RESULT,
        type: "check-outcome-confirmed-deleted",
      },
    ],
    unknown,
  );
  expect(confirmed).toEqual({
    requestId: 3,
    result: DELETE_RESULT,
    signingFingerprint: "fp-1",
    status: "cleaning-local",
  });

  const stillAliveReloading = run(
    [
      { requestId: 4, type: "check-outcome-started" },
      {
        message: "Account was not deleted.",
        reloadRequestId: 5,
        requestId: 4,
        type: "check-outcome-still-alive",
      },
    ],
    unknown,
  );
  expect(stillAliveReloading).toEqual({
    pendingActionError: "Account was not deleted.",
    requestId: 5,
    status: "loading-status",
  });

  const stillAliveNeedsSignIn = run(
    [
      { requestId: 6, type: "check-outcome-started" },
      {
        message: "Log in to try again.",
        reloadRequestId: null,
        requestId: 6,
        type: "check-outcome-still-alive",
      },
    ],
    unknown,
  );
  expect(stillAliveNeedsSignIn).toEqual(INITIAL_DELETE_ACCOUNT_STATE);
});

test("local cleanup failure locks switcher and retries without re-entering deleting", () => {
  const failedCleanup = run([
    { requestId: 1, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
    { type: "open-confirmation" },
    { requestId: 2, signingFingerprint: "fp-1", type: "delete-started" },
    { requestId: 2, result: DELETE_RESULT, type: "delete-succeeded" },
    { message: "Database busy", requestId: 2, type: "local-cleanup-failed" },
  ]);

  expect(isDeleteAccountLocked(failedCleanup)).toBe(true);
  expect(
    run(
      [{ type: "signed-out" }, { requestId: 3, type: "load-started" }],
      failedCleanup,
    ),
  ).toBe(failedCleanup);

  const finished = run(
    [
      { requestId: 4, type: "retry-local-cleanup" },
      {
        requestId: 4,
        type: "local-cleanup-succeeded",
        warnings: ["Cache warning"],
        wasLastIdentity: false,
      },
    ],
    failedCleanup,
  );
  expect(finished).toEqual({
    result: DELETE_RESULT,
    status: "deleted",
    warnings: ["Cache warning"],
    wasLastIdentity: false,
  });
});

test("null-status AccountDeletionRequestError maps to user-facing copy instead of raw transport text", () => {
  const transportError = new AccountDeletionRequestError(
    "DELETE /auth/account: Failed to fetch",
    null,
    null,
  );
  expect(describeAccountDeletionLoadError(transportError)).not.toContain(
    "DELETE /auth/account",
  );
  const classified = classifyAccountDeletionError(transportError);
  expect(classified.kind).toBe("outcome-unknown");
  expect(classified.message).not.toContain("DELETE /auth/account");
});

test("runtime-scoped delete-account store preserves pending cleanup across remounts and isolates runtimes", () => {
  const runtimeA = {} as Parameters<typeof getOrCreateDeleteAccountStore>[0];
  const runtimeB = {} as Parameters<typeof getOrCreateDeleteAccountStore>[0];
  const storeA1 = getOrCreateDeleteAccountStore(runtimeA);
  storeA1.dispatch({ requestId: 1, type: "load-started" });
  storeA1.dispatch({
    deletionStatus: DELETABLE_STATUS,
    requestId: 1,
    type: "load-succeeded",
  });
  storeA1.dispatch({ type: "open-confirmation" });
  storeA1.dispatch({
    requestId: 2,
    signingFingerprint: "fp-1",
    type: "delete-started",
  });
  storeA1.dispatch({
    requestId: 2,
    result: DELETE_RESULT,
    type: "delete-succeeded",
  });
  storeA1.dispatch({
    message: "Partial failure",
    requestId: 2,
    type: "local-cleanup-failed",
  });

  expect(getOrCreateDeleteAccountStore(runtimeA).snapshot.status).toBe(
    "local-cleanup-failed",
  );
  expect(getOrCreateDeleteAccountStore(runtimeB).snapshot).toEqual(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
});
