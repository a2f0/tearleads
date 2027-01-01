import { z } from "zod";
import {
  arraySchema,
  codeSchema,
  loosePlainObject,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  schemaGuard,
} from "../../schema";
import {
  OrganizationBillingStatusSchema,
  OrganizationBillingSubscriptionSourceSchema,
} from "../billing/organizationBilling";
import { SESSION_ERROR_CODES } from "./sessionFailure";

export const ACCOUNT_DELETE_ERROR_CODES = {
  /** Personal organization has an active App Store or Google Play subscription that must be acknowledged before deletion. */
  nativeSubscriptionAcknowledgementRequired:
    "native_subscription_acknowledgement_required",
  /** Platform operators must leave the operator organization's Admins group before deleting their account. */
  rootForbidden: "account_delete_root_forbidden",
  /** Caller is the sole administrator of a shared organization that still has other active members or active billing. */
  soleAdminSharedOrganization: "sole_admin_shared_organization",
  /** Stripe subscription cancellation failed before tombstoning the account. */
  stripeCancellationFailed: "stripe_cancellation_failed",
  /** Provided second-factor code did not match or was already consumed. */
  twoFactorInvalid: "two_factor_invalid",
  /** Too many invalid second-factor codes; wait until the lockout expires. */
  twoFactorLocked: "two_factor_locked",
  /** Two-factor authentication is enabled on the account and requires a TOTP or recovery code. */
  twoFactorRequired: "two_factor_required",
} as const;

export const AccountDeleteErrorCodeSchema = codeSchema(
  ACCOUNT_DELETE_ERROR_CODES,
);

export type AccountDeleteErrorCode = z.infer<
  typeof AccountDeleteErrorCodeSchema
>;

export const AccountDeletionBlockingOrganizationSchema = loosePlainObject({
  hasActiveBilling: z.boolean(),
  memberCount: nonNegativeIntegerSchema,
  organizationId: nonEmptyStringSchema,
});

export type AccountDeletionBlockingOrganizationResponse = z.infer<
  typeof AccountDeletionBlockingOrganizationSchema
>;

export const AccountDeletionPersonalBillingSchema = loosePlainObject({
  canCancelDirectly: z.boolean(),
  currentPeriodEndsAt: z.string().nullable(),
  hasActiveNativeSubscription: z.boolean(),
  status: OrganizationBillingStatusSchema.nullable(),
  subscriptionSource: OrganizationBillingSubscriptionSourceSchema.nullable(),
});

export type AccountDeletionPersonalBillingResponse = z.infer<
  typeof AccountDeletionPersonalBillingSchema
>;

export const AccountDeletionStatusResponseSchema = loosePlainObject({
  blockingSharedOrganizations: arraySchema(
    AccountDeletionBlockingOrganizationSchema,
  ),
  canDelete: z.boolean(),
  defaultOrganizationId: nonEmptyStringSchema,
  isRootOperator: z.boolean(),
  leavingSharedOrganizationIds: arraySchema(nonEmptyStringSchema),
  personalBilling: AccountDeletionPersonalBillingSchema,
  requiresTwoFactor: z.boolean(),
});

export type AccountDeletionStatusResponse = z.infer<
  typeof AccountDeletionStatusResponseSchema
>;

export const DeleteAccountResponseSchema = loosePlainObject({
  deleted: z.literal(true),
  deletedAt: z.string(),
  disabledSharedOrganizationIds: arraySchema(nonEmptyStringSchema),
  personalOrganizationId: nonEmptyStringSchema,
  personalOrganizationPurged: z.boolean(),
  stripeSubscriptionCancelled: z.boolean(),
});

export type DeleteAccountResponse = z.infer<typeof DeleteAccountResponseSchema>;

export const DeleteAccountErrorResponseSchema = loosePlainObject({
  code: AccountDeleteErrorCodeSchema,
  error: nonEmptyStringSchema,
  organizationIds: arraySchema(nonEmptyStringSchema).optional(),
});

export type DeleteAccountErrorResponse = z.infer<
  typeof DeleteAccountErrorResponseSchema
>;

/**
 * HTTP 401 envelope for `DELETE /auth/account`, covering both stale-session
 * rejections from auth middleware (`session_refresh_required`) and second-factor
 * refusals (`two_factor_required`, `two_factor_invalid`).
 */
export const DeleteAccountUnauthorizedResponseSchema = loosePlainObject({
  code: z
    .literal([
      SESSION_ERROR_CODES.refreshRequired,
      ACCOUNT_DELETE_ERROR_CODES.twoFactorRequired,
      ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid,
    ])
    .optional(),
  error: z.string(),
});

export type DeleteAccountUnauthorizedResponse = z.infer<
  typeof DeleteAccountUnauthorizedResponseSchema
>;

export const isAccountDeletionStatusResponse = schemaGuard(
  AccountDeletionStatusResponseSchema,
);

export const isDeleteAccountResponse = schemaGuard(DeleteAccountResponseSchema);

export const isDeleteAccountErrorResponse = schemaGuard(
  DeleteAccountErrorResponseSchema,
);
