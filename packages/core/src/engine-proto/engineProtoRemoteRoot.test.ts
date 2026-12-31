import { describe, expect, test } from "bun:test";
import type { EngineRemoteRootAdminInput } from "../engine/engineRemoteWorkflowTypes";
import type { EngineWasmSyncStatus } from "../engine-wasm/engineWasmSyncTypes";
import {
  createEngineBillingProtoMethods,
  type EngineRemoteBillingWorkflowInput,
  type EngineRemoteRootBillingAdminInput,
} from "../engineProtoBillingClients";
import { type NativeEngineHost, openNativeMemoryEngine } from "../native";

const API_ORIGIN = "https://api.example.test";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const SUBJECT_ID = "33333333-3333-4333-8333-333333333333";
const CLAIM_TOKEN = "proto-roundtrip-claim-token-01234567";

type HttpExpectation<T> = readonly [
  label: string,
  input: T,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: Readonly<Record<string, unknown>> | undefined,
];

function getCase<T>(label: string, input: T, path: string): HttpExpectation<T> {
  return [label, input, "GET", path];
}

function postCase<T>(
  label: string,
  input: T,
  path: string,
  body?: Readonly<Record<string, unknown>> | undefined,
): HttpExpectation<T> {
  return [label, input, "POST", path, body];
}

function openAuthedHost(): NativeEngineHost {
  const nowMs = Date.now();
  const host = openNativeMemoryEngine();
  host.migrateSchema();
  host.syncInit({
    apiOrigin: API_ORIGIN,
    deviceId: "dev-roundtrip",
    userId: USER_ID,
  });
  host.syncSetSession({
    issuedAtMs: nowMs,
    loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-rt" },
    token: "tok-rt",
    userId: USER_ID,
  });
  return host;
}

function assertRoundTripHttp<T>(
  host: NativeEngineHost,
  cases: ReadonlyArray<HttpExpectation<T>>,
  invoke: (input: T) => EngineWasmSyncStatus,
): void {
  for (const [
    label,
    input,
    expectedMethod,
    expectedPath,
    expectedBody,
  ] of cases) {
    const status = invoke(input);
    const eff = status.effects.find((e) => e.type === "sendHttp");
    if (eff?.type !== "sendHttp") {
      throw new Error(
        `Expected sendHttp effect for ${label}, got ${JSON.stringify(status.lastWorkflowResult)}`,
      );
    }
    // Abort the in-flight HTTP request so the single HTTP slot is free for the next case.
    host.syncDeliverHttpError(eff.requestId, "roundtrip_probe_abort", false);
    expect({ label, method: eff.method, url: eff.url }).toEqual({
      label,
      method: expectedMethod,
      url: `${API_ORIGIN}${expectedPath}`,
    });
    if (expectedBody) {
      const decoded: unknown = JSON.parse(
        new TextDecoder().decode(eff.body ?? new Uint8Array()),
      );
      expect(decoded).toEqual(expectedBody);
    }
  }
}

describe("Typed Protobuf round-trip coverage for all root admin and billing operations", () => {
  test("every OSS RemoteRootAdminOperation maps fields and emits exact /root/* HTTP request", () => {
    const host = openAuthedHost();
    try {
      const rootCases: ReadonlyArray<
        HttpExpectation<EngineRemoteRootAdminInput>
      > = [
        getCase(
          "listIdentities (rootOnly=true)",
          {
            cursor: "cur-1",
            fingerprint: "deadbeef0123",
            isRoot: true,
            limit: 25,
            operation: "listIdentities",
            rootOnly: true,
            userId: USER_ID,
          },
          `/root/identities?cursor=cur-1&fingerprint=deadbeef0123&limit=25&rootOnly=true&userId=${USER_ID}`,
        ),
        getCase(
          "listIdentities (rootOnly=false)",
          { isRoot: true, operation: "listIdentities", rootOnly: false },
          "/root/identities?rootOnly=false",
        ),
        getCase(
          "getIdentity",
          { isRoot: true, operation: "getIdentity", userId: USER_ID },
          `/root/identities/${USER_ID}`,
        ),
        getCase(
          "listIdentityOrganizations",
          {
            isRoot: true,
            operation: "listIdentityOrganizations",
            userId: USER_ID,
          },
          `/root/identities/${USER_ID}/organizations`,
        ),
        getCase(
          "listOrganizations",
          {
            cursor: "c2",
            isRoot: true,
            limit: 10,
            operation: "listOrganizations",
            search: "acme",
          },
          "/root/organizations?cursor=c2&limit=10&search=acme",
        ),
        getCase(
          "getOrganization",
          {
            isRoot: true,
            operation: "getOrganization",
            organizationId: ORG_ID,
          },
          `/root/organizations/${ORG_ID}`,
        ),
        getCase(
          "listOrganizationIdentities",
          {
            cursor: "c3",
            isRoot: true,
            limit: 15,
            operation: "listOrganizationIdentities",
            organizationId: ORG_ID,
          },
          `/root/organizations/${ORG_ID}/identities?cursor=c3&limit=15`,
        ),
        getCase(
          "getOrganizationDataUsage",
          {
            isRoot: true,
            operation: "getOrganizationDataUsage",
            organizationId: ORG_ID,
          },
          `/root/organizations/${ORG_ID}/data-usage`,
        ),
        getCase(
          "listDataUsageReport",
          {
            cursor: "c4",
            isRoot: true,
            limit: 20,
            operation: "listDataUsageReport",
            search: "beta",
          },
          "/root/reports/data-usage?cursor=c4&limit=20&search=beta",
        ),
        getCase(
          "listPendingBlobDeletions",
          {
            cursor: "c5",
            isRoot: true,
            limit: 30,
            operation: "listPendingBlobDeletions",
            organizationId: ORG_ID,
          },
          `/root/blobs/pending-deletion?cursor=c5&limit=30&organizationId=${ORG_ID}`,
        ),
        getCase(
          "getOpsHealthReport",
          { isRoot: true, operation: "getOpsHealthReport" },
          "/root/reports/ops-health",
        ),
        getCase(
          "listJobs",
          { isRoot: true, operation: "listJobs" },
          "/root/jobs",
        ),
        getCase(
          "listJobRuns (running)",
          {
            cursor: "c6",
            isRoot: true,
            jobId: "blob-gc",
            limit: 5,
            operation: "listJobRuns",
            status: "running",
          },
          "/root/jobs/blob-gc/runs?cursor=c6&limit=5&status=running",
        ),
        getCase(
          "listJobRuns (succeeded)",
          {
            isRoot: true,
            jobId: "blob-gc",
            operation: "listJobRuns",
            status: "succeeded",
          },
          "/root/jobs/blob-gc/runs?status=succeeded",
        ),
        getCase(
          "listJobRuns (failed)",
          {
            isRoot: true,
            jobId: "blob-gc",
            operation: "listJobRuns",
            status: "failed",
          },
          "/root/jobs/blob-gc/runs?status=failed",
        ),
        getCase(
          "getJobRun",
          {
            isRoot: true,
            jobId: "blob-gc",
            operation: "getJobRun",
            runId: "run-42",
          },
          "/root/jobs/blob-gc/runs/run-42",
        ),
        getCase(
          "listAuditEvents",
          {
            cursor: "c7",
            isRoot: true,
            limit: 40,
            operation: "listAuditEvents",
            subjectId: SUBJECT_ID,
          },
          `/root/audit-events?cursor=c7&limit=40&subjectId=${SUBJECT_ID}`,
        ),
        [
          "suspendIdentity",
          { isRoot: true, operation: "suspendIdentity", userId: USER_ID },
          "PUT",
          `/root/identities/${USER_ID}/suspension`,
        ],
        [
          "liftIdentitySuspension",
          {
            isRoot: true,
            operation: "liftIdentitySuspension",
            userId: USER_ID,
          },
          "DELETE",
          `/root/identities/${USER_ID}/suspension`,
        ],
      ];

      assertRoundTripHttp(host, rootCases, (input) =>
        host.remoteRootAdmin(input),
      );
    } finally {
      host.close();
    }
  });

  test("every commercial EngineBillingService workflow action and root billing op emits exact HTTP request", () => {
    const host = openAuthedHost();
    try {
      const billing = createEngineBillingProtoMethods(host.protoTransport());
      const billingCases: ReadonlyArray<
        HttpExpectation<EngineRemoteBillingWorkflowInput>
      > = [
        getCase(
          "billing.getStatus",
          { action: "getStatus", organizationId: ORG_ID },
          `/organizations/${ORG_ID}/billing`,
        ),
        postCase(
          "billing.startTrial",
          { action: "startTrial", organizationId: ORG_ID },
          `/organizations/${ORG_ID}/billing/trial`,
        ),
        getCase(
          "billing.getHistory",
          { action: "getHistory", organizationId: ORG_ID },
          `/organizations/${ORG_ID}/billing/history`,
        ),
        getCase(
          "billing.getManagementUrl",
          { action: "getManagementUrl", organizationId: ORG_ID },
          `/organizations/${ORG_ID}/billing/management-url`,
        ),
        getCase(
          "billing.checkNativeEligibility",
          {
            action: "checkNativeEligibility",
            organizationId: ORG_ID,
            store: "app_store",
          },
          `/organizations/${ORG_ID}/billing/native/eligibility?store=app_store`,
        ),
        postCase(
          "billing.claimNativeSubscription",
          {
            action: "claimNativeSubscription",
            organizationId: ORG_ID,
            store: "play_store",
          },
          `/organizations/${ORG_ID}/billing/native/play_store/claim`,
        ),
        getCase(
          "billing.getStripeOptions",
          { action: "getStripeOptions", organizationId: ORG_ID },
          `/organizations/${ORG_ID}/billing/stripe/options`,
        ),
        postCase(
          "billing.createStripeCheckout",
          {
            action: "createStripeCheckout",
            claimToken: CLAIM_TOKEN,
            organizationId: ORG_ID,
            priceId: "price_pro",
          },
          `/organizations/${ORG_ID}/billing/stripe/checkout`,
          { priceId: "price_pro" },
        ),
        postCase(
          "billing.createStripeCheckoutSession",
          {
            action: "createStripeCheckoutSession",
            organizationId: ORG_ID,
            priceId: "price_pro",
            returnUrl: "https://app.example.test/billing",
          },
          `/organizations/${ORG_ID}/billing/stripe/checkout-session`,
          {
            priceId: "price_pro",
            returnUrl: "https://app.example.test/billing",
          },
        ),
        postCase(
          "billing.cancelStripeSubscription",
          { action: "cancelStripeSubscription", organizationId: ORG_ID },
          `/organizations/${ORG_ID}/billing/stripe/cancel`,
        ),
        postCase(
          "billing.changeStripePlan",
          {
            action: "changeStripePlan",
            currentSeatCount: 4,
            organizationId: ORG_ID,
            priceId: "price_team",
          },
          `/organizations/${ORG_ID}/billing/stripe/plan`,
          { currentSeatCount: 4, priceId: "price_team" },
        ),
      ];

      assertRoundTripHttp(host, billingCases, (input) =>
        billing.remoteBillingWorkflow(input),
      );

      const rootBillingCases: ReadonlyArray<
        HttpExpectation<EngineRemoteRootBillingAdminInput>
      > = [
        getCase(
          "rootBilling.listOrganizationRevenuecatEvents",
          {
            cursor: "rc-1",
            isRoot: true,
            limit: 12,
            operation: "listOrganizationRevenuecatEvents",
            organizationId: ORG_ID,
          },
          `/root/organizations/${ORG_ID}/revenuecat-events?cursor=rc-1&limit=12`,
        ),
        getCase(
          "rootBilling.listRevenuecatEventsReport (unmatched)",
          {
            cursor: "rc-2",
            disposition: "unmatched",
            isRoot: true,
            limit: 8,
            operation: "listRevenuecatEventsReport",
          },
          "/root/reports/revenuecat-events?cursor=rc-2&limit=8&disposition=unmatched",
        ),
        getCase(
          "rootBilling.listRevenuecatEventsReport (ignored)",
          {
            disposition: "ignored",
            isRoot: true,
            operation: "listRevenuecatEventsReport",
          },
          "/root/reports/revenuecat-events?disposition=ignored",
        ),
      ];

      assertRoundTripHttp(host, rootBillingCases, (input) =>
        billing.remoteRootBillingAdmin(input),
      );
    } finally {
      host.close();
    }
  });
});
