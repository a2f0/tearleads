import { toOptionalBigInt } from "./engine-proto/engineProtoBackupMethods";
import {
  buildCommonRootQueryFields,
  encodeOptionalEnum,
  encodeRequiredEnum,
} from "./engine-proto/engineProtoRemoteMappers";
import { requireProtoSyncStatus } from "./engine-proto/engineProtoSyncMappers";
import type { EngineWasmSyncStatus } from "./engine-wasm/engineWasmSyncTypes";
import {
  type AsyncEngineBillingServiceClient,
  createAsyncEngineBillingServiceClient,
  createEngineBillingServiceClient,
  type EngineBillingServiceClient,
} from "./generated/tearleads/engine/billing/v1/billing_client";
import {
  BillingWorkflowAction,
  NativeSubscriptionStoreKind,
  OrganizationBillingPhaseKind,
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
  RootBillingAdminOperation,
  RootRevenuecatDispositionFilter,
} from "./generated/tearleads/engine/billing/v1/billing_pb";
import type {
  AsyncifyMethods,
  CoreAsyncTransport,
  CoreWasmTransport,
} from "./transport";

export {
  type AsyncEngineBillingServiceClient,
  BillingWorkflowAction,
  createAsyncEngineBillingServiceClient,
  createEngineBillingServiceClient,
  type EngineBillingServiceClient,
  NativeSubscriptionStoreKind,
  OrganizationBillingPhaseKind,
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
  RootBillingAdminOperation,
  RootRevenuecatDispositionFilter,
};

export type EngineNativeSubscriptionStore =
  "app_store" | "play_store" | "test_store";

export type EngineRemoteBillingWorkflowInput = {
  readonly claimToken?: string;
  readonly organizationId: string;
  readonly nowIso?: string;
} & (
  | {
      readonly action: "createStripeCheckout";
      readonly claimToken: string;
      readonly priceId: string;
    }
  | {
      readonly action:
        | "getStatus"
        | "getHistory"
        | "getManagementUrl"
        | "checkNativeEligibility"
        | "startTrial"
        | "claimNativeSubscription"
        | "getStripeOptions"
        | "createStripeCheckoutSession"
        | "cancelStripeSubscription"
        | "changeStripePlan";
      readonly store?: EngineNativeSubscriptionStore;
      readonly priceId?: string;
      readonly returnUrl?: string;
      readonly currentSeatCount?: number;
    }
);

export interface EngineRemoteRootBillingAdminInput {
  readonly claimToken?: string;
  readonly isRoot: boolean;
  readonly operation:
    | "listOrganizationRevenuecatEvents"
    | "listRevenuecatEventsReport";
  readonly organizationId?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly disposition?: "unmatched" | "ignored" | "both";
  readonly nowIso?: string;
}

export interface EngineBillingProtoMethods {
  remoteBillingWorkflow(
    input: EngineRemoteBillingWorkflowInput,
  ): EngineWasmSyncStatus;
  remoteRootBillingAdmin(
    input: EngineRemoteRootBillingAdminInput,
  ): EngineWasmSyncStatus;
}

export type AsyncEngineBillingProtoMethods =
  AsyncifyMethods<EngineBillingProtoMethods>;

const BILLING_ACTION_MAP: ReadonlyMap<string, BillingWorkflowAction> = new Map([
  ["getStatus", BillingWorkflowAction.GET_STATUS],
  ["getHistory", BillingWorkflowAction.GET_HISTORY],
  ["getManagementUrl", BillingWorkflowAction.GET_MANAGEMENT_URL],
  ["checkNativeEligibility", BillingWorkflowAction.CHECK_NATIVE_ELIGIBILITY],
  ["startTrial", BillingWorkflowAction.START_TRIAL],
  ["claimNativeSubscription", BillingWorkflowAction.CLAIM_NATIVE_SUBSCRIPTION],
  ["getStripeOptions", BillingWorkflowAction.GET_STRIPE_OPTIONS],
  ["createStripeCheckout", BillingWorkflowAction.CREATE_STRIPE_CHECKOUT],
  [
    "createStripeCheckoutSession",
    BillingWorkflowAction.CREATE_STRIPE_CHECKOUT_SESSION,
  ],
  [
    "cancelStripeSubscription",
    BillingWorkflowAction.CANCEL_STRIPE_SUBSCRIPTION,
  ],
  ["changeStripePlan", BillingWorkflowAction.CHANGE_STRIPE_PLAN],
]);

const NATIVE_STORE_MAP: ReadonlyMap<string, NativeSubscriptionStoreKind> =
  new Map([
    ["app_store", NativeSubscriptionStoreKind.APP_STORE],
    ["play_store", NativeSubscriptionStoreKind.PLAY_STORE],
    ["test_store", NativeSubscriptionStoreKind.TEST_STORE],
  ]);

const ROOT_BILLING_OP_MAP: ReadonlyMap<string, RootBillingAdminOperation> =
  new Map([
    [
      "listOrganizationRevenuecatEvents",
      RootBillingAdminOperation.LIST_ORGANIZATION_REVENUECAT_EVENTS,
    ],
    [
      "listRevenuecatEventsReport",
      RootBillingAdminOperation.LIST_REVENUECAT_EVENTS_REPORT,
    ],
  ]);

const REVENUECAT_DISPOSITION_MAP: ReadonlyMap<
  string,
  RootRevenuecatDispositionFilter
> = new Map([
  ["unmatched", RootRevenuecatDispositionFilter.UNMATCHED],
  ["ignored", RootRevenuecatDispositionFilter.IGNORED],
  ["both", RootRevenuecatDispositionFilter.BOTH],
]);

export function buildRemoteBillingWorkflowRequest(
  input: EngineRemoteBillingWorkflowInput,
) {
  const action = encodeRequiredEnum(
    input.action,
    BILLING_ACTION_MAP,
    "org billing action",
  );
  const currentSeatCount =
    input.action !== "createStripeCheckout" &&
    input.currentSeatCount !== undefined
      ? toOptionalBigInt(input.currentSeatCount, "currentSeatCount", true)
      : undefined;
  const returnUrl =
    input.action !== "createStripeCheckout" ? input.returnUrl : undefined;
  const store =
    input.action !== "createStripeCheckout"
      ? encodeOptionalEnum(
          input.store,
          NATIVE_STORE_MAP,
          NativeSubscriptionStoreKind.UNSPECIFIED,
          "native subscription store",
        )
      : NativeSubscriptionStoreKind.UNSPECIFIED;
  return {
    action,
    ...(input.claimToken !== undefined ? { claimToken: input.claimToken } : {}),
    ...(currentSeatCount !== undefined ? { currentSeatCount } : {}),
    ...(input.nowIso !== undefined ? { nowIso: input.nowIso } : {}),
    organizationId: input.organizationId,
    ...(input.priceId !== undefined ? { priceId: input.priceId } : {}),
    ...(returnUrl !== undefined ? { returnUrl } : {}),
    store,
  };
}

export function buildRemoteRootBillingAdminRequest(
  input: EngineRemoteRootBillingAdminInput,
) {
  return {
    ...buildCommonRootQueryFields(input),
    disposition: encodeOptionalEnum(
      input.disposition,
      REVENUECAT_DISPOSITION_MAP,
      RootRevenuecatDispositionFilter.UNSPECIFIED,
      "revenuecat disposition",
    ),
    isRoot: input.isRoot,
    operation: encodeRequiredEnum(
      input.operation,
      ROOT_BILLING_OP_MAP,
      "remoteRootBillingAdmin operation",
    ),
  };
}

export function createEngineBillingProtoMethods(
  transport: CoreWasmTransport,
): EngineBillingProtoMethods {
  const billing = createEngineBillingServiceClient(transport);
  return {
    remoteBillingWorkflow(input) {
      return requireProtoSyncStatus(
        billing.remoteBillingWorkflow(buildRemoteBillingWorkflowRequest(input))
          .status,
        "RemoteBillingWorkflow",
        "EngineBillingService",
      );
    },
    remoteRootBillingAdmin(input) {
      return requireProtoSyncStatus(
        billing.remoteRootBillingAdmin(
          buildRemoteRootBillingAdminRequest(input),
        ).status,
        "RemoteRootBillingAdmin",
        "EngineBillingService",
      );
    },
  };
}

export function createAsyncEngineBillingProtoMethods(
  transport: CoreAsyncTransport,
): AsyncEngineBillingProtoMethods {
  const billing = createAsyncEngineBillingServiceClient(transport);
  return {
    async remoteBillingWorkflow(input) {
      const res = await billing.remoteBillingWorkflow(
        buildRemoteBillingWorkflowRequest(input),
      );
      return requireProtoSyncStatus(
        res.status,
        "RemoteBillingWorkflow",
        "EngineBillingService",
      );
    },
    async remoteRootBillingAdmin(input) {
      const res = await billing.remoteRootBillingAdmin(
        buildRemoteRootBillingAdminRequest(input),
      );
      return requireProtoSyncStatus(
        res.status,
        "RemoteRootBillingAdmin",
        "EngineBillingService",
      );
    },
  };
}
