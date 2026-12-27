import type { OrganizationBillingStatus } from "@tearleads/api-shared/schema";
import type {
  AccountDeleteErrorCode,
  AccountDeletionStatusResponse,
} from "@tearleads/validators/response";

export type AccountDeletionErrorStatus = 401 | 409 | 429 | 502;

export class AccountDeletionError extends Error {
  constructor(
    message: string,
    readonly status: AccountDeletionErrorStatus,
    readonly code: AccountDeleteErrorCode,
    readonly organizationIds?: readonly string[] | undefined,
  ) {
    super(message);
  }
}

export type AccountDeletionStripeCheckoutState =
  | { readonly kind: "none" }
  | { readonly attemptId: string; readonly kind: "expired" }
  | { readonly attemptId: string; readonly kind: "pending" };

export interface AccountDeletionStripeSnapshot {
  readonly canCancelDirectly: boolean;
  readonly checkout: AccountDeletionStripeCheckoutState;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
}

export interface AccountDeletionStripeTarget {
  readonly hasStripeSeatBinding: boolean;
  readonly isPersonal: boolean;
  readonly organizationId: string;
  readonly ownsSubscription: boolean;
  readonly snapshot: AccountDeletionStripeSnapshot;
}

export interface AccountDeletionPreflightState {
  readonly deletedAt: Date | null;
  readonly personalBillingStatus: OrganizationBillingStatus | null;
  readonly purgingSharedOrganizationIds: readonly string[];
  readonly status: AccountDeletionStatusResponse;
  readonly stripeTargets: readonly AccountDeletionStripeTarget[];
}

export interface AccountDeletionCommitResult {
  readonly alreadyDeleted: boolean;
  readonly alreadyPurged: boolean;
  readonly deletedAt: Date;
  readonly disabledSharedOrganizationIds: readonly string[];
  readonly personalOrganizationId: string;
  readonly purgingSharedOrganizationIds: readonly string[];
}
