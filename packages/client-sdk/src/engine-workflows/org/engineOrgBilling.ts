import type { EngineRemoteBillingWorkflowInput } from "@tearleads/core/engine-billing";
import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import {
  OrganizationBillingHistoryResponseSchema,
  OrganizationBillingResponseSchema,
  type OrganizationNativePurchaseEligibilityResponse,
  OrganizationNativePurchaseEligibilityResponseSchema,
  type StripeCancelResponse,
  type StripeCheckoutOptionsResponse,
  StripeCheckoutOptionsResponseSchema,
  type StripeCheckoutSessionResponse,
  type StripePlanChange,
} from "@tearleads/validators/response";
import type {
  OrganizationBilling,
  OrganizationBillingHistory,
  OrganizationBillingManagementUrl,
} from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readRecordField,
  runEngineRemoteBillingWorkflow,
} from "../engineRemoteWorkflow";
import { signInForRequest } from "./engineOrgRequestSession";

export interface EngineBillingSessionContext {
  readonly apiBaseUrl?: string | undefined;
  readonly tearleads: Tearleads;
}

type BillingErrorWithCode = Error & {
  readonly code?: string;
  readonly status?: number | null;
};

function rethrowBillingError(error: unknown): never {
  if (error instanceof EngineRemoteWorkflowError) {
    const wrapped: BillingErrorWithCode = Object.assign(
      new Error(error.message),
      {
        ...(error.errorCode ? { code: error.errorCode } : {}),
        ...(error.status !== null ? { status: error.status } : {}),
      },
    );
    throw wrapped;
  }
  throw error;
}

async function runBillingWorkflow<T>(
  client: EngineClient,
  input: EngineRemoteBillingWorkflowInput,
  parse: (data: WorkflowData) => T,
  session?: EngineBillingSessionContext,
): Promise<T> {
  try {
    const signIn = signInForRequest(client, session);
    if (signIn) await signIn;
    return parse(await runEngineRemoteBillingWorkflow(client, input));
  } catch (error: unknown) {
    rethrowBillingError(error);
  }
}

type WorkflowData = Readonly<Record<string, unknown>>;

/** What `value` is as `schema` has it, or null if it is not that. */
function parsedOrNull<T>(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { readonly data: T; readonly success: true }
      | { readonly success: false };
  },
  value: unknown,
): T | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseBillingStatusPayload(
  data: WorkflowData,
): OrganizationBilling | null {
  return parsedOrNull(
    OrganizationBillingResponseSchema,
    readRecordField(data, "billing"),
  );
}

/** Has the engine do `action` for an organization, and reads its billing status. */
const billingStatusAfter =
  (action: "getStatus" | "startTrial") =>
  (
    client: EngineClient,
    organizationId: string,
    session?: EngineBillingSessionContext,
  ): Promise<OrganizationBilling | null> =>
    runBillingWorkflow(
      client,
      { action, organizationId },
      parseBillingStatusPayload,
      session,
    );

/** Has the engine do `action` for an organization, and reads the answer. */
const billingAnswerTo =
  <T>(
    action:
      | "cancelStripeSubscription"
      | "getHistory"
      | "getManagementUrl"
      | "getStripeOptions",
    parse: (data: WorkflowData) => T,
  ) =>
  (client: EngineClient, organizationId: string): Promise<T> =>
    runBillingWorkflow(client, { action, organizationId }, parse);

export const loadEngineBilling = billingStatusAfter("getStatus");

export const startEngineTrial = billingStatusAfter("startTrial");

export const loadEngineBillingHistory = billingAnswerTo(
  "getHistory",
  (data): OrganizationBillingHistory | null =>
    parsedOrNull(OrganizationBillingHistoryResponseSchema, data),
);

export const loadEngineBillingManagementUrl = billingAnswerTo(
  "getManagementUrl",
  (data): OrganizationBillingManagementUrl | null => {
    const managementUrl = readRecordField(data, "managementUrl");
    return {
      managementUrl: typeof managementUrl === "string" ? managementUrl : null,
    };
  },
);

export function checkEngineNativePurchaseEligibility(
  client: EngineClient,
  organizationId: string,
  store: NativeSubscriptionStore,
  session?: EngineBillingSessionContext,
): Promise<OrganizationNativePurchaseEligibilityResponse | null> {
  return runBillingWorkflow(
    client,
    {
      action: "checkNativeEligibility",
      organizationId,
      store,
    },
    (data) => {
      const normalized =
        readRecordField(data, "eligible") === true &&
        readRecordField(data, "reason") === undefined
          ? { ...data, reason: null }
          : data;
      return parsedOrNull(
        OrganizationNativePurchaseEligibilityResponseSchema,
        normalized,
      );
    },
    session,
  );
}

export function claimEngineNativeSubscription(
  client: EngineClient,
  organizationId: string,
  store: NativeSubscriptionStore,
  session?: EngineBillingSessionContext,
): Promise<OrganizationBilling | null> {
  return runBillingWorkflow(
    client,
    {
      action: "claimNativeSubscription",
      organizationId,
      store,
    },
    parseBillingStatusPayload,
    session,
  );
}

export const loadEngineStripeCheckoutOptions = billingAnswerTo(
  "getStripeOptions",
  (data): StripeCheckoutOptionsResponse | null =>
    parsedOrNull(StripeCheckoutOptionsResponseSchema, data),
);

export function createEngineStripeCheckout(
  client: EngineClient,
  organizationId: string,
  priceId: string,
): Promise<{
  readonly clientSecret: string;
  readonly subscriptionId: string;
} | null> {
  return runBillingWorkflow(
    client,
    {
      action: "createStripeCheckout",
      claimToken: generateEngineClaimToken(),
      organizationId,
      priceId,
    },
    (data) => {
      const clientSecret = readRecordField(data, "clientSecret");
      const subscriptionId = readRecordField(data, "subscriptionId");
      if (
        typeof clientSecret !== "string" ||
        typeof subscriptionId !== "string"
      ) {
        return null;
      }
      return { clientSecret, subscriptionId };
    },
  );
}

export function createEngineStripeCheckoutSession(
  client: EngineClient,
  organizationId: string,
  priceId: string,
  returnUrl: string,
): Promise<StripeCheckoutSessionResponse | null> {
  return runBillingWorkflow(
    client,
    {
      action: "createStripeCheckoutSession",
      organizationId,
      priceId,
      returnUrl,
    },
    (data) => {
      const url = readRecordField(data, "url");
      return { url: typeof url === "string" ? url : null };
    },
  );
}

export const cancelEngineStripeSubscription = billingAnswerTo(
  "cancelStripeSubscription",
  (data): StripeCancelResponse | null => {
    const cancelAt = readRecordField(data, "cancelAt");
    return { cancelAt: typeof cancelAt === "number" ? cancelAt : null };
  },
);

export async function changeEngineStripePlan(
  client: EngineClient,
  organizationId: string,
  priceId: string,
  currentSeatCount: number,
): Promise<StripePlanChange | null> {
  try {
    return await runBillingWorkflow(
      client,
      {
        action: "changeStripePlan",
        currentSeatCount,
        organizationId,
        priceId,
      },
      (data) => {
        const change = readRecordField(data, "change");
        return change === "upgraded" ||
          change === "scheduled" ||
          change === "kept"
          ? change
          : null;
      },
    );
  } catch (error: unknown) {
    if (error instanceof Error && "status" in error && error.status === 503) {
      return null;
    }
    throw error;
  }
}
