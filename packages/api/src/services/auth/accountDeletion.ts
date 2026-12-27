import type { DeleteAccountRequest } from "@tearleads/validators/request";
import {
  ACCOUNT_DELETE_ERROR_CODES,
  type AccountDeletionStatusResponse,
  type DeleteAccountResponse,
} from "@tearleads/validators/response";
import type { StripeApiDeps } from "../../billing/stripeApi";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { readTwoFactorSecretKey } from "../../utils/serverSecrets";
import { commitAccountDeletionWorkflow } from "../../workflows/auth/accountDeletion/commitDeletion";
import {
  assertAccountDeletionEligible,
  evaluateAccountDeletionPreflight,
} from "../../workflows/auth/accountDeletion/preflight";
import { AccountDeletionError } from "../../workflows/auth/accountDeletion/types";
import { checkSecondFactorCode } from "../../workflows/auth/twoFactor/codeCheck";
import { loadTwoFactorRecord } from "../../workflows/auth/twoFactor/store";
import { runOrganizationPurgeMaintenance } from "../billing/organizationPurge";
import type { cancelStripeSubscription } from "../billing/stripeCheckout";
import { cleanupExpiredBlobStages } from "../blobs/multipartStage";
import type { ApiServiceRuntime } from "../runtime";
import { cancelPersonalStripeBeforeTombstone } from "./accountDeletionStripe";

export { AccountDeletionError } from "../../workflows/auth/accountDeletion/types";

export interface AccountDeletionSessionStore {
  readonly destroyUserSession: (input: {
    sessionId: string;
    userId: string;
  }) => Promise<boolean>;
  readonly listUserSessions: (input: {
    currentToken: string;
    userId: string;
  }) => Promise<readonly { readonly id: string }[]>;
}

export interface AccountDeletionServiceDeps {
  readonly cancelStripeSubscription?: typeof cancelStripeSubscription;
  readonly now?: () => Date;
  readonly runOrganizationPurgeMaintenance?: typeof runOrganizationPurgeMaintenance;
  readonly stripe?: StripeApiDeps;
}

async function sweepAllUserSessions(
  sessions: AccountDeletionSessionStore,
  userId: string,
): Promise<void> {
  try {
    const live = await sessions.listUserSessions({ currentToken: "", userId });
    const results = await Promise.allSettled(
      live.map((session) =>
        sessions.destroyUserSession({ sessionId: session.id, userId }),
      ),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        console.error(
          "Failed to revoke session during account deletion:",
          result.reason,
        );
        reportBackgroundFailure(result.reason);
      }
    }
  } catch (error) {
    console.error("Failed to sweep sessions during account deletion:", error);
    reportBackgroundFailure(error);
  }
}

async function requireAccountDeletionSecondFactor(
  runtime: ApiServiceRuntime,
  userId: string,
  twoFactor: DeleteAccountRequest["twoFactor"],
  now: Date,
): Promise<void> {
  const record = await loadTwoFactorRecord(runtime.db, userId);
  if (!record?.enabledAt) {
    return;
  }
  if (!twoFactor) {
    throw new AccountDeletionError(
      "Two-factor code required to delete account",
      401,
      ACCOUNT_DELETE_ERROR_CODES.twoFactorRequired,
    );
  }
  // Never accept remembered-device bypass for destructive account deletion.
  const outcome = await checkSecondFactorCode({
    answer: twoFactor,
    executor: runtime.db,
    now,
    record,
    serverSecret: readTwoFactorSecretKey(),
  });
  if (outcome.status === "locked") {
    throw new AccountDeletionError(
      "Too many invalid two-factor codes; try again later",
      429,
      ACCOUNT_DELETE_ERROR_CODES.twoFactorLocked,
    );
  }
  if (outcome.status === "invalid") {
    throw new AccountDeletionError(
      "Invalid two-factor code",
      401,
      ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid,
    );
  }
}

async function cleanupRemainingUserBlobStages(input: {
  readonly now: Date;
  readonly runtime: ApiServiceRuntime;
  readonly userId: string;
}): Promise<void> {
  try {
    while (true) {
      const stages = await cleanupExpiredBlobStages(input.runtime, {
        now: input.now,
        ownerUserId: input.userId,
      });
      if (stages.failedStages > 0) {
        const failure = new AggregateError(
          stages.failures,
          "User staged blob cleanup failed after account deletion",
        );
        console.error(
          "Remaining user blob stage cleanup failed after account deletion:",
          failure,
        );
        reportBackgroundFailure(failure);
        return;
      }
      if (stages.scannedStages === 0) {
        return;
      }
    }
  } catch (error) {
    console.error(
      "Remaining user blob stage cleanup failed after account deletion:",
      error,
    );
    reportBackgroundFailure(error);
  }
}

async function attemptImmediatePurgedSharedOrganizations(input: {
  readonly deps: AccountDeletionServiceDeps;
  readonly now: Date;
  readonly organizationIds: readonly string[];
  readonly runtime: ApiServiceRuntime;
}): Promise<void> {
  if (input.organizationIds.length === 0) {
    return;
  }
  const runPurge =
    input.deps.runOrganizationPurgeMaintenance ??
    runOrganizationPurgeMaintenance;
  try {
    await runPurge(input.runtime, {
      now: input.now,
      organizationIds: [...input.organizationIds],
    });
  } catch (error) {
    console.error(
      "Immediate sole-member shared organization purge failed after account deletion:",
      error,
    );
    reportBackgroundFailure(error, "billing.purge");
  }
}

async function attemptImmediatePersonalPurge(input: {
  readonly alreadyPurged: boolean;
  readonly deps: AccountDeletionServiceDeps;
  readonly now: Date;
  readonly organizationId: string;
  readonly runtime: ApiServiceRuntime;
}): Promise<boolean> {
  if (input.alreadyPurged) {
    return true;
  }
  const runPurge =
    input.deps.runOrganizationPurgeMaintenance ??
    runOrganizationPurgeMaintenance;
  try {
    const summary = await runPurge(input.runtime, {
      now: input.now,
      organizationIds: [input.organizationId],
    });
    return summary.purged > 0 && summary.failed === 0;
  } catch (error) {
    console.error(
      "Immediate personal organization purge failed after account deletion:",
      error,
    );
    reportBackgroundFailure(error, "billing.purge");
    return false;
  }
}

export async function getAccountDeletionStatus(
  runtime: ApiServiceRuntime,
  userId: string,
  deps: AccountDeletionServiceDeps = {},
): Promise<AccountDeletionStatusResponse> {
  const now = deps.now ? deps.now() : new Date();
  const preflight = await evaluateAccountDeletionPreflight(runtime.db, {
    now,
    stripe: deps.stripe,
    userId,
  });
  if (!preflight) {
    throw new Error("Authenticated user not found");
  }
  return preflight.status;
}

export async function deleteAccount(
  runtime: ApiServiceRuntime,
  sessions: AccountDeletionSessionStore,
  caller: {
    readonly sourceIpAddress: string | null;
    readonly userId: string;
  },
  input: DeleteAccountRequest,
  deps: AccountDeletionServiceDeps = {},
): Promise<DeleteAccountResponse> {
  const now = deps.now ? deps.now() : new Date();
  const preflight = await evaluateAccountDeletionPreflight(runtime.db, {
    now,
    stripe: deps.stripe,
    userId: caller.userId,
  });
  if (!preflight) {
    throw new Error("Authenticated user not found");
  }
  if (preflight.deletedAt !== null) {
    await sweepAllUserSessions(sessions, caller.userId);
    return {
      deleted: true,
      deletedAt: preflight.deletedAt.toISOString(),
      disabledSharedOrganizationIds: [],
      personalOrganizationId: preflight.status.defaultOrganizationId,
      personalOrganizationPurged: preflight.personalBillingStatus === "purged",
      stripeSubscriptionCancelled: false,
    };
  }
  assertAccountDeletionEligible(
    preflight,
    input.acknowledgeActiveNativeSubscription === true,
  );
  await requireAccountDeletionSecondFactor(
    runtime,
    caller.userId,
    input.twoFactor,
    now,
  );

  const stripeCleanup = await cancelPersonalStripeBeforeTombstone({
    deps,
    hasRecordedStripeCheckout: preflight.hasRecordedStripeCheckout,
    hasStripeSeatBinding: preflight.hasStripeSeatBinding,
    hasUnexpiredStripeCheckout: preflight.hasUnexpiredStripeCheckout,
    now,
    organizationId: preflight.status.defaultOrganizationId,
    runtime,
    stripeSnapshot: preflight.stripeSnapshot,
    userId: caller.userId,
  });

  const committed = await commitAccountDeletionWorkflow(runtime.db, {
    acknowledgeActiveNativeSubscription:
      input.acknowledgeActiveNativeSubscription === true,
    expectedStripeSnapshot: preflight.stripeSnapshot,
    now,
    sourceIpAddress: caller.sourceIpAddress,
    stripe: deps.stripe,
    stripeCheckedBeforeCommit: stripeCleanup.checked,
    userId: caller.userId,
  });
  // Revoke all live sessions & WebSockets immediately after the tombstone
  // commits, before potentially slow object-storage purge and stage cleanup.
  await sweepAllUserSessions(sessions, caller.userId);
  const personalOrganizationPurged = await attemptImmediatePersonalPurge({
    alreadyPurged: committed.alreadyPurged,
    deps,
    now,
    organizationId: committed.personalOrganizationId,
    runtime,
  });
  await attemptImmediatePurgedSharedOrganizations({
    deps,
    now,
    organizationIds: committed.purgingSharedOrganizationIds,
    runtime,
  });
  await cleanupRemainingUserBlobStages({
    now,
    runtime,
    userId: caller.userId,
  });

  return {
    deleted: true,
    deletedAt: committed.deletedAt.toISOString(),
    disabledSharedOrganizationIds: [...committed.disabledSharedOrganizationIds],
    personalOrganizationId: committed.personalOrganizationId,
    personalOrganizationPurged,
    stripeSubscriptionCancelled: stripeCleanup.cancelled,
  };
}
