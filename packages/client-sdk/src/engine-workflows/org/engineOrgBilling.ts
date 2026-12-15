import type { EngineRemoteOrgWorkflowInput } from "@tearleads/core/engine-wasm";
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
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";

export interface EngineBillingSessionContext {
  readonly apiBaseUrl?: string | undefined;
  readonly tearleads: Tearleads;
}

type BillingErrorWithCode = Error & {
  readonly code?: string;
  readonly status?: number | null;
};

type EngineBillingWorkflowInput = Extract<
  EngineRemoteOrgWorkflowInput,
  { readonly operation: "billing" }
>;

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
  input: EngineBillingWorkflowInput,
  parse: (data: Readonly<Record<string, unknown>>) => T,
  session?: EngineBillingSessionContext,
): Promise<T> {
  try {
    if (session?.apiBaseUrl) {
      await ensureAuthenticatedEngineSyncSession(
        client,
        session.apiBaseUrl,
        session.tearleads,
      );
    }
    return parse(await runEngineRemoteOrgWorkflow(client, input));
  } catch (error: unknown) {
    rethrowBillingError(error);
  }
}

function parseBillingStatusPayload(
  data: Readonly<Record<string, unknown>>,
): OrganizationBilling | null {
  const parsed = OrganizationBillingResponseSchema.safeParse(
    readRecordField(data, "billing"),
  );
  return parsed.success ? parsed.data : null;
}

export function loadEngineBilling(
  client: EngineClient,
  organizationId: string,
  session?: EngineBillingSessionContext,
): Promise<OrganizationBilling | null> {
  return runBillingWorkflow(
    client,
    { action: "getStatus", operation: "billing", organizationId },
    parseBillingStatusPayload,
    session,
  );
}

export function startEngineTrial(
  client: EngineClient,
  organizationId: string,
  session?: EngineBillingSessionContext,
): Promise<OrganizationBilling | null> {
  return runBillingWorkflow(
    client,
    { action: "startTrial", operation: "billing", organizationId },
    parseBillingStatusPayload,
    session,
  );
}

export function loadEngineBillingHistory(
  client: EngineClient,
  organizationId: string,
): Promise<OrganizationBillingHistory | null> {
  return runBillingWorkflow(
    client,
    { action: "getHistory", operation: "billing", organizationId },
    (data) => {
      const parsed = OrganizationBillingHistoryResponseSchema.safeParse(data);
      return parsed.success ? parsed.data : null;
    },
  );
}

export function loadEngineBillingManagementUrl(
  client: EngineClient,
  organizationId: string,
): Promise<OrganizationBillingManagementUrl | null> {
  return runBillingWorkflow(
    client,
    { action: "getManagementUrl", operation: "billing", organizationId },
    (data) => {
      const managementUrl = readRecordField(data, "managementUrl");
      return {
        managementUrl: typeof managementUrl === "string" ? managementUrl : null,
      };
    },
  );
}

export function checkEngineNativePurchaseEligibility(
  client: EngineClient,
  organizationId: string,
  store: NativeSubscriptionStore,
): Promise<OrganizationNativePurchaseEligibilityResponse | null> {
  return runBillingWorkflow(
    client,
    {
      action: "checkNativeEligibility",
      operation: "billing",
      organizationId,
      store,
    },
    (data) => {
      const normalized =
        readRecordField(data, "eligible") === true &&
        readRecordField(data, "reason") === undefined
          ? { ...data, reason: null }
          : data;
      const parsed =
        OrganizationNativePurchaseEligibilityResponseSchema.safeParse(
          normalized,
        );
      return parsed.success ? parsed.data : null;
    },
  );
}

export function claimEngineNativeSubscription(
  client: EngineClient,
  organizationId: string,
  store: NativeSubscriptionStore,
): Promise<OrganizationBilling | null> {
  return runBillingWorkflow(
    client,
    {
      action: "claimNativeSubscription",
      operation: "billing",
      organizationId,
      store,
    },
    parseBillingStatusPayload,
  );
}

export function loadEngineStripeCheckoutOptions(
  client: EngineClient,
  organizationId: string,
): Promise<StripeCheckoutOptionsResponse | null> {
  return runBillingWorkflow(
    client,
    { action: "getStripeOptions", operation: "billing", organizationId },
    (data) => {
      const parsed = StripeCheckoutOptionsResponseSchema.safeParse(data);
      return parsed.success ? parsed.data : null;
    },
  );
}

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
      operation: "billing",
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
      operation: "billing",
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

export function cancelEngineStripeSubscription(
  client: EngineClient,
  organizationId: string,
): Promise<StripeCancelResponse | null> {
  return runBillingWorkflow(
    client,
    {
      action: "cancelStripeSubscription",
      operation: "billing",
      organizationId,
    },
    (data) => {
      const cancelAt = readRecordField(data, "cancelAt");
      return { cancelAt: typeof cancelAt === "number" ? cancelAt : null };
    },
  );
}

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
        operation: "billing",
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
