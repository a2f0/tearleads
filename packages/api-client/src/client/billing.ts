import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import {
  cancelStripeSubscriptionOperation,
  changeStripePlanOperation,
  claimNativeOrganizationSubscriptionOperation,
  createStripeCheckoutOperation,
  createStripeCheckoutSessionOperation,
  getOrganizationBillingHistoryOperation,
  getOrganizationBillingManagementUrlOperation,
  getOrganizationBillingOperation,
  getOrganizationNativePurchaseEligibilityOperation,
  getStripeCheckoutOptionsOperation,
  startOrganizationTrialOperation,
} from "@tearleads/validators/operation";
import type { OkJsonOperation } from "../operationResponse";
import type { OperationBodyArguments } from "../operationTransport";
import { bindPrototypeMethods } from "../requestInternals";
import {
  nativeEligibilityPath,
  nativeSubscriptionClaimPath,
  type OrganizationBillingPath,
  organizationBillingPath,
} from "../routes/organizations/billing";
import type { RequestResultOptions } from "../types";
import type { ApiClientContext } from "./apiClientContext";

type BillingOperation = OkJsonOperation & {
  readonly path: OrganizationBillingPath;
};

/** Organization billing state, native store claims, and Stripe checkout. */
export class BillingArea {
  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, BillingArea.prototype);
  }

  private sendBilling<Operation extends BillingOperation>(
    operation: Operation,
    organizationId: string,
    ...body: OperationBodyArguments<Operation>
  ) {
    return this.context.sendTo(
      operation,
      organizationBillingPath(operation, organizationId),
      undefined,
      ...body,
    );
  }

  private sendBillingResult<Operation extends BillingOperation>(
    operation: Operation,
    organizationId: string,
    options: RequestResultOptions,
    ...body: OperationBodyArguments<Operation>
  ) {
    return this.context.sendResultTo(
      operation,
      organizationBillingPath(operation, organizationId),
      options,
      ...body,
    );
  }

  getOrganizationBilling(organizationId: string) {
    return this.sendBilling(getOrganizationBillingOperation, organizationId);
  }

  getOrganizationBillingHistory(organizationId: string) {
    return this.sendBilling(
      getOrganizationBillingHistoryOperation,
      organizationId,
    );
  }

  getOrganizationBillingManagementUrl(organizationId: string) {
    return this.sendBilling(
      getOrganizationBillingManagementUrlOperation,
      organizationId,
    );
  }

  getOrganizationNativePurchaseEligibility(
    organizationId: string,
    store: NativeSubscriptionStore,
  ) {
    return this.context.sendTo(
      getOrganizationNativePurchaseEligibilityOperation,
      nativeEligibilityPath(organizationId, store),
      undefined,
    );
  }

  claimNativeOrganizationSubscription(
    organizationId: string,
    store: NativeSubscriptionStore,
  ) {
    return this.context.sendResultTo(
      claimNativeOrganizationSubscriptionOperation,
      nativeSubscriptionClaimPath(organizationId, store),
      { reportErrors: false },
    );
  }

  /** Empty options means unconfigured; 403/409 remain errors. */
  getStripeCheckoutOptions(
    organizationId: string,
    options: RequestResultOptions = {},
  ) {
    return this.sendBillingResult(
      getStripeCheckoutOptionsOperation,
      organizationId,
      options,
    );
  }

  /**
   * Starts (or resumes) the inline subscription when the buyer presses Pay,
   * at the plan they chose. A plan that is no longer offered or an existing
   * subscription is a 409 with a billing code.
   */
  createStripeCheckout(
    organizationId: string,
    priceId: string,
    options: RequestResultOptions = {},
  ) {
    return this.sendBillingResult(
      createStripeCheckoutOperation,
      organizationId,
      options,
      { priceId },
    );
  }

  /**
   * Opens hosted checkout for the chosen plan. A refused plan is a 409 with a
   * billing code; an unconfigured integration is a null URL.
   */
  createStripeCheckoutSession(
    organizationId: string,
    priceId: string,
    returnUrl: string,
    options: RequestResultOptions = {},
  ) {
    return this.sendBillingResult(
      createStripeCheckoutSessionOperation,
      organizationId,
      options,
      { priceId, returnUrl },
    );
  }

  /** Schedules period-end cancellation; any non-2xx resolves null. */
  cancelStripeSubscription(organizationId: string) {
    return this.sendBilling(cancelStripeSubscriptionOperation, organizationId);
  }

  /**
   * Changes the active Stripe subscription's plan from the one at
   * `currentSeatCount`: a larger plan is charged now, a smaller one is
   * scheduled for renewal. A refused change, including one whose current plan
   * changed meanwhile, is a 409 with a billing code; an unconfigured
   * integration is a 503.
   */
  changeStripePlan(
    organizationId: string,
    priceId: string,
    currentSeatCount: number,
    options: RequestResultOptions = {},
  ) {
    return this.sendBillingResult(
      changeStripePlanOperation,
      organizationId,
      options,
      { currentSeatCount, priceId },
    );
  }

  startOrganizationTrial(organizationId: string) {
    return this.sendBilling(startOrganizationTrialOperation, organizationId);
  }
}
