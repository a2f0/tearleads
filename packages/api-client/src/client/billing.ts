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
import { bindPrototypeMethods } from "../requestInternals";
import { organizationBilling } from "../routes/organizations/billing";
import { organizationStripeCheckout } from "../routes/organizations/stripeCheckout";
import type { RequestResultOptions } from "../types";
import type { ApiClientContext } from "./apiClientContext";

const checkout = organizationStripeCheckout;

const STRIPE_CHECKOUT_OPS = {
  checkout: {
    operation: createStripeCheckoutOperation,
    route: checkout.checkout,
  },
  checkoutSession: {
    operation: createStripeCheckoutSessionOperation,
    route: checkout.checkoutSession,
  },
  options: {
    operation: getStripeCheckoutOptionsOperation,
    route: checkout.options,
  },
  plan: {
    operation: changeStripePlanOperation,
    route: checkout.plan,
  },
} as const;

/** Organization billing state, native store claims, and Stripe checkout. */
export class BillingArea {
  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, BillingArea.prototype);
  }

  getOrganizationBilling(organizationId: string) {
    return this.context.send(
      organizationBilling.get,
      organizationBilling.get.path(organizationId),
      getOrganizationBillingOperation,
    );
  }

  getOrganizationBillingHistory(organizationId: string) {
    return this.context.send(
      organizationBilling.history,
      organizationBilling.history.path(organizationId),
      getOrganizationBillingHistoryOperation,
    );
  }

  getOrganizationBillingManagementUrl(organizationId: string) {
    return this.context.send(
      organizationBilling.managementUrl,
      organizationBilling.managementUrl.path(organizationId),
      getOrganizationBillingManagementUrlOperation,
    );
  }

  getOrganizationNativePurchaseEligibility(
    organizationId: string,
    store: NativeSubscriptionStore,
  ) {
    return this.context.send(
      organizationBilling.nativeEligibility,
      organizationBilling.nativeEligibility.path(organizationId, store),
      getOrganizationNativePurchaseEligibilityOperation,
    );
  }

  claimNativeOrganizationSubscription(
    organizationId: string,
    store: NativeSubscriptionStore,
  ) {
    return this.context.sendResult(
      organizationBilling.nativeClaim,
      organizationBilling.nativeClaim.path(organizationId, store),
      claimNativeOrganizationSubscriptionOperation,
      undefined,
      { reportErrors: false },
    );
  }

  private sendCheckoutResult<T>(
    entry: {
      readonly operation:
        | typeof getStripeCheckoutOptionsOperation
        | typeof createStripeCheckoutOperation
        | typeof createStripeCheckoutSessionOperation
        | typeof changeStripePlanOperation;
      readonly route: {
        readonly isResponse: (value: unknown) => value is T;
        readonly method: "GET" | "POST";
        readonly path: (organizationId: string) => string;
      };
    },
    organizationId: string,
    body: unknown,
    options: RequestResultOptions,
  ) {
    const { operation, route } = entry;
    return this.context.sendResult(
      route,
      route.path(organizationId),
      operation,
      body,
      options,
    );
  }

  /** Empty options means unconfigured; 403/409 remain errors. */
  getStripeCheckoutOptions(
    organizationId: string,
    options: RequestResultOptions = {},
  ) {
    return this.sendCheckoutResult(
      STRIPE_CHECKOUT_OPS.options,
      organizationId,
      undefined,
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
    return this.sendCheckoutResult(
      STRIPE_CHECKOUT_OPS.checkout,
      organizationId,
      checkout.checkout.body(priceId),
      options,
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
    const body = checkout.checkoutSession.body(priceId, returnUrl);
    return this.sendCheckoutResult(
      STRIPE_CHECKOUT_OPS.checkoutSession,
      organizationId,
      body,
      options,
    );
  }

  /** Schedules period-end cancellation; any non-2xx resolves null. */
  cancelStripeSubscription(organizationId: string) {
    return this.context.send(
      checkout.cancel,
      checkout.cancel.path(organizationId),
      cancelStripeSubscriptionOperation,
    );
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
    return this.sendCheckoutResult(
      STRIPE_CHECKOUT_OPS.plan,
      organizationId,
      checkout.plan.body(priceId, currentSeatCount),
      options,
    );
  }

  startOrganizationTrial(organizationId: string) {
    return this.context.send(
      organizationBilling.startTrial,
      organizationBilling.startTrial.path(organizationId),
      startOrganizationTrialOperation,
    );
  }
}
