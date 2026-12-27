import { describeSchema } from "../jsonSchemaAnnotations";
import { DeleteAccountRequestSchema } from "../request";
import {
  AccountDeletionBlockingOrganizationSchema,
  AccountDeletionPersonalBillingSchema,
  AccountDeletionStatusResponseSchema,
  DeleteAccountErrorResponseSchema,
  DeleteAccountResponseSchema,
  DeleteAccountUnauthorizedResponseSchema,
} from "../response";

describeSchema(
  AccountDeletionBlockingOrganizationSchema,
  "A shared organization that blocks account deletion because the caller is its sole remaining administrator while other members or active billing remain.",
  {
    hasActiveBilling:
      "True when the organization has active or trialing sync billing.",
    memberCount: "Active roster members currently in the organization.",
    organizationId: "The blocking shared organization id.",
  },
);

describeSchema(
  AccountDeletionPersonalBillingSchema,
  "Billing summary of the caller's personal organization for account deletion preflight.",
  {
    canCancelDirectly:
      "True when the API will cancel a Stripe subscription at period end before deleting the account.",
    currentPeriodEndsAt:
      "End of the current paid period, or null when not on a paid period.",
    hasActiveNativeSubscription:
      "True when an App Store or Google Play subscription is currently active and must be acknowledged before deletion.",
    status: "Current billing status of the personal organization, or null.",
    subscriptionSource:
      "Store of record (`stripe` or `native`) for the personal organization, or null.",
  },
);

describeSchema(
  AccountDeletionStatusResponseSchema,
  "Preflight evaluation of whether the signed-in user can delete their account and what deletion will affect.",
  {
    blockingSharedOrganizations:
      "Shared organizations where the caller is the sole administrator with other active members or active billing.",
    canDelete:
      "True when neither root-operator standing nor any blocking shared organization prevents deletion.",
    defaultOrganizationId: "The caller's personal organization id.",
    isRootOperator:
      "True when the caller administers the operator organization.",
    leavingSharedOrganizationIds:
      "Non-blocking active shared organizations whose roster entry will be disabled and seats released.",
    personalBilling: "Personal organization billing summary.",
    requiresTwoFactor:
      "True when deleting the account requires a TOTP or recovery code.",
  },
);

describeSchema(
  DeleteAccountRequestSchema,
  "Confirmation payload for permanently deleting the signed-in account.",
  {
    acknowledgeActiveNativeSubscription:
      "Must be `true` when the personal organization has an active native store subscription.",
    twoFactor:
      "Current authenticator or recovery code, required whenever two-factor authentication is enabled.",
  },
);

describeSchema(
  DeleteAccountResponseSchema,
  "Confirms that the account has been tombstoned, shared memberships disabled, and personal purge triggered.",
  {
    deleted: "Always `true` once the account tombstone has committed.",
    deletedAt: "Server timestamp when the account was tombstoned.",
    disabledSharedOrganizationIds:
      "Shared organizations where the user's roster entry was disabled.",
    personalOrganizationId: "The user's personal organization id.",
    personalOrganizationPurged:
      "True when the immediate personal-organization data purge completed before returning; false if background maintenance will retry.",
    stripeSubscriptionCancelled:
      "True when a Stripe subscription on the personal organization was cancelled at period end before tombstoning.",
  },
);

describeSchema(
  DeleteAccountErrorResponseSchema,
  "A structured refusal from account deletion.",
  {
    code: "Machine-readable reason why deletion did not proceed.",
    organizationIds:
      "Blocking shared organization ids when `code` is `sole_admin_shared_organization`.",
  },
);

describeSchema(
  DeleteAccountUnauthorizedResponseSchema,
  "A 401 from account deletion: either a stale bearer session or a missing/invalid second-factor code.",
  {
    code: "`session_refresh_required` for a stale session; `two_factor_required` or `two_factor_invalid` for second-factor verification failures.",
  },
);
