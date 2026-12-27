import { expect, test } from "bun:test";
import {
  AccountDeletionRequestError,
  type AccountDeletionStatus,
  type DeleteAccountResult,
} from "@tearleads/client-sdk/engine-workflows";
import {
  classifyAccountDeletionError,
  describeAccountDeletionLoadError,
} from "./deleteAccountErrors";
import {
  canProceedWithAccountDeletion,
  type DeleteAccountEvent,
  type DeleteAccountState,
  INITIAL_DELETE_ACCOUNT_STATE,
  isDeleteAccountLocked,
  shouldLoadDeleteAccountStatus,
  transitionDeleteAccount,
} from "./deleteAccountMachine";
import { getOrCreateDeleteAccountStore } from "./deleteAccountRuntime";

const FP = "fp-1";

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
    ...DELETABLE_STATUS.personalBilling,
    canCancelDirectly: false,
    hasActiveNativeSubscription: true,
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

const readyState = (deletionStatus = DELETABLE_STATUS) =>
  run([
    { requestId: 1, signingFingerprint: FP, type: "load-started" },
    { deletionStatus, requestId: 1, type: "load-succeeded" },
  ]);

const TO_DELETING_EVENTS: readonly DeleteAccountEvent[] = [
  { requestId: 1, signingFingerprint: FP, type: "load-started" },
  { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
  { type: "open-confirmation" },
  { requestId: 2, signingFingerprint: FP, type: "delete-started" },
];

test("happy path transitions from signed-out through loading, ready, deleting, cleaning-local, and deleted", () => {
  const ready = readyState();
  expect(ready).toEqual({
    acknowledgedNativeSubscription: false,
    actionError: null,
    confirmationOpen: false,
    deletionStatus: DELETABLE_STATUS,
    signingFingerprint: FP,
    status: "ready",
  });
  expect(shouldLoadDeleteAccountStatus(ready, FP)).toBe(false);
  expect(shouldLoadDeleteAccountStatus(ready, "fp-other")).toBe(true);

  const openReady = run([{ type: "open-confirmation" }], ready);
  expect(
    run(
      [
        {
          requestId: 2,
          signingFingerprint: "fp-other",
          type: "delete-started",
        },
      ],
      openReady,
    ),
  ).toBe(openReady);
  const deleting = run(
    [{ requestId: 2, signingFingerprint: FP, type: "delete-started" }],
    openReady,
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
    signingFingerprint: FP,
    status: "cleaning-local",
  });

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
    resetError: null,
    result: DELETE_RESULT,
    status: "deleted",
    warnings: [],
    wasLastIdentity: true,
  });
  expect(isDeleteAccountLocked(deleted)).toBe(false);
  expect(run([{ signingFingerprint: null, type: "signed-out" }], deleted)).toBe(
    deleted,
  );
  // Creating a new signed-out identity immediately clears a wasLastIdentity receipt.
  expect(
    run([{ signingFingerprint: "fp-new", type: "signed-out" }], deleted),
  ).toEqual(INITIAL_DELETE_ACCOUNT_STATE);
  expect(
    run(
      [{ message: "Storage unavailable", type: "start-fresh-failed" }],
      deleted,
    ),
  ).toMatchObject({ resetError: "Storage unavailable", status: "deleted" });
  expect(run([{ type: "reset" }], deleted)).toEqual(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
});

test("signed-out during deleting replays on definite delete-failed, while a mid-delete renewal restores ready", () => {
  const deleting = run(TO_DELETING_EVENTS);

  const signedOutMidDelete = run([{ type: "signed-out" }], deleting);
  expect(signedOutMidDelete).toMatchObject({
    signedOutDuringDelete: true,
    status: "deleting",
  });

  expect(
    run(
      [
        {
          keepConfirmationOpen: true,
          message: "Invalid code",
          requestId: 2,
          type: "delete-failed",
        },
      ],
      signedOutMidDelete,
    ),
  ).toEqual({
    notice: { message: "Invalid code", signingFingerprint: FP },
    status: "signed-out",
  });

  // If the session renewed before the refusal arrived, stay in ready.
  const renewedMidDelete = run([{ type: "signed-in" }], signedOutMidDelete);
  expect(
    run(
      [
        {
          keepConfirmationOpen: true,
          message: "Invalid code",
          requestId: 2,
          type: "delete-failed",
        },
      ],
      renewedMidDelete,
    ),
  ).toMatchObject({ actionError: "Invalid code", status: "ready" });
});

test("load-started carries pendingActionError into ready on load-succeeded", () => {
  const ready = run([
    {
      pendingActionError: "Transfer administration first.",
      requestId: 3,
      signingFingerprint: FP,
      type: "load-started",
    },
    { deletionStatus: BLOCKED_STATUS, requestId: 3, type: "load-succeeded" },
  ]);
  expect(ready).toMatchObject({
    actionError: "Transfer administration first.",
    deletionStatus: BLOCKED_STATUS,
    status: "ready",
  });
});

test("stale requestIds cannot overwrite newer loads or failures", () => {
  const loadingSecond = run([
    { requestId: 1, signingFingerprint: FP, type: "load-started" },
    { requestId: 2, signingFingerprint: FP, type: "load-started" },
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
  expect(
    run(
      [
        {
          deletionStatus: DELETABLE_STATUS,
          requestId: 2,
          type: "load-succeeded",
        },
      ],
      loadingSecond,
    ).status,
  ).toBe("ready");
});

test("blocked and unacknowledged native-subscription accounts cannot open confirmation or start deletion", () => {
  expect(canProceedWithAccountDeletion(BLOCKED_STATUS, false)).toBe(false);
  expect(canProceedWithAccountDeletion(NATIVE_BILLING_STATUS, false)).toBe(
    false,
  );
  expect(canProceedWithAccountDeletion(NATIVE_BILLING_STATUS, true)).toBe(true);

  const blocked = readyState(BLOCKED_STATUS);
  expect(run([{ type: "open-confirmation" }], blocked)).toBe(blocked);
  const nativeReady = readyState(NATIVE_BILLING_STATUS);
  expect(run([{ type: "open-confirmation" }], nativeReady)).toBe(nativeReady);
  expect(
    run(
      [
        { acknowledged: true, type: "toggle-native-acknowledgement" },
        { type: "open-confirmation" },
      ],
      nativeReady,
    ),
  ).toMatchObject({
    acknowledgedNativeSubscription: true,
    confirmationOpen: true,
    status: "ready",
  });
});

test("outcome-unknown stays locked, ignores sign-out, and preserves notice when signed out", () => {
  const unknown = run([
    ...TO_DELETING_EVENTS,
    {
      message: "Connection dropped.",
      requestId: 2,
      type: "delete-outcome-unknown",
    },
  ]);
  expect(unknown.status).toBe("outcome-unknown");
  expect(isDeleteAccountLocked(unknown)).toBe(true);
  expect(run([{ type: "signed-out" }], unknown)).toBe(unknown);

  expect(
    run(
      [
        { requestId: 3, type: "check-outcome-started" },
        {
          requestId: 3,
          result: null,
          type: "check-outcome-confirmed-deleted",
        },
      ],
      unknown,
    ),
  ).toEqual({
    requestId: 3,
    result: null,
    signingFingerprint: FP,
    status: "cleaning-local",
  });

  expect(
    run(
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
    ),
  ).toEqual({
    pendingActionError: "Account was not deleted.",
    requestId: 5,
    signingFingerprint: FP,
    status: "loading-status",
  });

  const signedOutNotice = run(
    [
      { requestId: 6, type: "check-outcome-started" },
      {
        message: "Your account was not deleted. Log in to try again.",
        reloadRequestId: null,
        requestId: 6,
        type: "check-outcome-still-alive",
      },
    ],
    unknown,
  );
  expect(signedOutNotice).toEqual({
    notice: {
      message: "Your account was not deleted. Log in to try again.",
      signingFingerprint: FP,
    },
    status: "signed-out",
  });
  expect(
    run([{ signingFingerprint: FP, type: "signed-out" }], signedOutNotice),
  ).toBe(signedOutNotice);
  expect(
    run(
      [{ signingFingerprint: "fp-other", type: "signed-out" }],
      signedOutNotice,
    ),
  ).toEqual(INITIAL_DELETE_ACCOUNT_STATE);
});

test("view-hidden clears loading, ready, and load-error caches without interrupting locked or deleted states", () => {
  const loadingThenHidden = run([
    { requestId: 1, signingFingerprint: FP, type: "load-started" },
    { type: "view-hidden" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
  ]);
  expect(loadingThenHidden).toEqual(INITIAL_DELETE_ACCOUNT_STATE);

  const readyOpen = run([
    { requestId: 1, signingFingerprint: FP, type: "load-started" },
    { deletionStatus: DELETABLE_STATUS, requestId: 1, type: "load-succeeded" },
    { type: "open-confirmation" },
  ]);
  expect(run([{ type: "view-hidden" }], readyOpen)).toEqual(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
  const loadError = run([
    { requestId: 1, signingFingerprint: FP, type: "load-started" },
    { message: "Network failed", requestId: 1, type: "load-failed" },
  ]);
  expect(run([{ type: "view-hidden" }], loadError)).toEqual(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
  const locked = run(
    [
      { requestId: 2, signingFingerprint: FP, type: "delete-started" },
      { message: "Dropped", requestId: 2, type: "delete-outcome-unknown" },
    ],
    readyOpen,
  );
  expect(run([{ type: "view-hidden" }], locked)).toBe(locked);
  const deleted = run(
    [
      { requestId: 3, type: "check-outcome-started" },
      { requestId: 3, result: null, type: "check-outcome-confirmed-deleted" },
      {
        requestId: 3,
        type: "local-cleanup-succeeded",
        warnings: [],
        wasLastIdentity: true,
      },
    ],
    locked,
  );
  expect(run([{ type: "view-hidden" }], deleted)).toBe(deleted);
});

test("local cleanup failure locks switcher and retries without re-entering deleting", () => {
  const failedCleanup = run([
    ...TO_DELETING_EVENTS,
    { requestId: 2, result: DELETE_RESULT, type: "delete-succeeded" },
    { message: "Database busy", requestId: 2, type: "local-cleanup-failed" },
  ]);

  expect(isDeleteAccountLocked(failedCleanup)).toBe(true);
  expect(
    run(
      [
        { type: "signed-out" },
        { requestId: 3, signingFingerprint: FP, type: "load-started" },
      ],
      failedCleanup,
    ),
  ).toBe(failedCleanup);

  expect(
    run(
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
    ),
  ).toEqual({
    resetError: null,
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
  const events: readonly DeleteAccountEvent[] = [
    ...TO_DELETING_EVENTS,
    { requestId: 2, result: DELETE_RESULT, type: "delete-succeeded" },
    { message: "Partial failure", requestId: 2, type: "local-cleanup-failed" },
  ];
  for (const event of events) storeA1.dispatch(event);
  expect(getOrCreateDeleteAccountStore(runtimeA).snapshot.status).toBe(
    "local-cleanup-failed",
  );
  expect(getOrCreateDeleteAccountStore(runtimeB).snapshot).toEqual(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
});
