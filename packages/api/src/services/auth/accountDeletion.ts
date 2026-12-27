import type { DeleteAccountRequest } from "@tearleads/validators/request";
import {
  ACCOUNT_DELETE_ERROR_CODES,
  type AccountDeletionStatusResponse,
  type DeleteAccountResponse,
} from "@tearleads/validators/response";
import {
  isStripeCheckoutConfigured,
  type StripeApiDeps,
} from "../../billing/stripeApi";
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
import { cancelStripeSubscription } from "../billing/stripeCheckout";
import type { ApiServiceRuntime } from "../runtime";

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

async function cancelPersonalStripeBeforeTombstone(input: {
  readonly deps: AccountDeletionServiceDeps;
  readonly organizationId: string;
  readonly runtime: ApiServiceRuntime;
  readonly userId: string;
}): Promise<boolean> {
  const stripe = input.deps.stripe ?? {};
  const cancel = input.deps.cancelStripeSubscription;
  if (!cancel && !isStripeCheckoutConfigured(stripe)) {
    throw new AccountDeletionError(
      "Stripe cancellation is unavailable; refusing to delete account while billing may remain active",
      502,
      ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
    );
  }
  try {
    const cancelled = await (cancel ?? cancelStripeSubscription)(
      input.runtime,
      input.organizationId,
      input.userId,
      { stripe },
    );
    return cancelled !== null;
  } catch (error) {
    console.error(
      "Failed to cancel Stripe subscription before account deletion:",
      error,
    );
    throw new AccountDeletionError(
      "Failed to cancel Stripe subscription before deleting account",
      502,
      ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
    );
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

  const stripeSubscriptionCancelled = preflight.status.personalBilling
    .canCancelDirectly
    ? await cancelPersonalStripeBeforeTombstone({
        deps,
        organizationId: preflight.status.defaultOrganizationId,
        runtime,
        userId: caller.userId,
      })
    : false;

  const committed = await commitAccountDeletionWorkflow(runtime.db, {
    acknowledgeActiveNativeSubscription:
      input.acknowledgeActiveNativeSubscription === true,
    now,
    sourceIpAddress: caller.sourceIpAddress,
    stripe: deps.stripe,
    userId: caller.userId,
  });
  const personalOrganizationPurged = await attemptImmediatePersonalPurge({
    alreadyPurged: committed.alreadyPurged,
    deps,
    now,
    organizationId: committed.personalOrganizationId,
    runtime,
  });
  await sweepAllUserSessions(sessions, caller.userId);

  return {
    deleted: true,
    deletedAt: committed.deletedAt.toISOString(),
    disabledSharedOrganizationIds: [...committed.disabledSharedOrganizationIds],
    personalOrganizationId: committed.personalOrganizationId,
    personalOrganizationPurged,
    stripeSubscriptionCancelled,
  };
}
