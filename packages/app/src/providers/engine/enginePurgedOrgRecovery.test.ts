import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  PurgedOrganizationRecoveryBillingRequiredError,
  type Tearleads,
} from "@tearleads/client-sdk";
import { createMockEngineClient } from "../../../test/helpers/mockEngineClient";
import { billingFixture } from "../../../test/helpers/organizationBillingTestFixtures";
import * as EngineAuthSessionHelpers from "./engineAuthSessionHelpers";
import * as EngineOrgBilling from "./engineOrgBilling";
import * as EngineOrgProvision from "./engineOrgProvision";
import { recoverEnginePurgedOrganization } from "./enginePurgedOrgRecovery";
import * as EngineRemoteWorkflow from "./engineRemoteWorkflow";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
});

function createFakeTearleads(setContext = mock(() => undefined)): Tearleads {
  const snapshot = { signingKeyPair: null };
  return {
    identity: { snapshot },
    session: {
      captureSignIn: () => () => true,
      organizationId: "purged-org",
      setContext,
      userId: "user-1",
    },
  } as unknown as Tearleads;
}

function billingFor(
  organizationId: string,
  status: "active" | "local" | "purged",
) {
  const active = status === "active";
  const fixture = billingFixture(active, active, false);
  return { ...fixture.billing, organizationId, status };
}

test("throws PurgedOrganizationRecoveryBillingRequiredError before local reset when replacement cannot sync", async () => {
  const clearCalls: unknown[] = [];
  const mockEngine = createMockEngineClient({
    dispatch: (cmd) => {
      if (cmd.method === "getDeviceEnrollment") {
        return {
          enrollment: {
            chainStateHash: "a".repeat(64),
            chainVersion: 1,
            deviceId: "dev-1",
            encapsulationPublicKey: "enc-pk",
            identityTrustDomain: "https://api.example",
            signingPublicKey: "sig-pk",
            status: "enrolled",
            updatedAt: "2026-04-02T12:00:00.000Z",
            userId: "user-1",
          },
          kind: "deviceEnrollment",
        };
      }
      if (cmd.method === "clearRemoteSyncState") {
        clearCalls.push(cmd);
      }
      return undefined;
    },
  });
  spies.push(
    spyOn(
      EngineAuthSessionHelpers,
      "ensureAuthenticatedEngineSyncSession",
    ).mockResolvedValue(undefined),
    spyOn(EngineOrgBilling, "loadEngineBilling").mockImplementation(
      async (_client, organizationId) =>
        organizationId === "purged-org"
          ? billingFor("purged-org", "purged")
          : billingFor(organizationId, "local"),
    ),
    spyOn(EngineOrgProvision, "createOrganizationViaEngine").mockResolvedValue({
      containerId: "rep-root",
      organizationId: "rep-org",
    }),
  );

  await expect(
    recoverEnginePurgedOrganization({
      apiBaseUrl: "https://api.example/v1",
      client: mockEngine.client,
      organizationId: "purged-org",
      organizationProfileName: "Recovered",
      tearleads: createFakeTearleads(),
    }),
  ).rejects.toBeInstanceOf(PurgedOrganizationRecoveryBillingRequiredError);
  expect(clearCalls).toHaveLength(0);
});

test("fails closed when user has no active enrolled device", async () => {
  const mockEngine = createMockEngineClient({
    dispatch: (cmd) => {
      if (cmd.method === "getDeviceEnrollment") {
        return { enrollment: null, kind: "deviceEnrollment" };
      }
      return undefined;
    },
  });
  const provisionSpy = spyOn(EngineOrgProvision, "createOrganizationViaEngine");
  spies.push(
    provisionSpy,
    spyOn(
      EngineAuthSessionHelpers,
      "ensureAuthenticatedEngineSyncSession",
    ).mockResolvedValue(undefined),
    spyOn(EngineOrgBilling, "loadEngineBilling").mockResolvedValue(
      billingFor("purged-org", "purged"),
    ),
  );

  await expect(
    recoverEnginePurgedOrganization({
      apiBaseUrl: "https://api.example",
      client: mockEngine.client,
      organizationId: "purged-org",
      tearleads: createFakeTearleads(),
    }),
  ).rejects.toThrow("enrolled user device encryption key");
  expect(provisionSpy).not.toHaveBeenCalled();
});

test("runs clearRemoteSyncState, finalizes replacement, and switches session context", async () => {
  const clearResult = {
    clearedContainerCreateIntentCount: 0,
    clearedContainerMoveIntentCount: 0,
    clearedDocumentMoveIntentCount: 0,
    clearedPrincipalPolicyCount: 1,
    clearedSyncCursorCount: 2,
    queuedAttachmentUploadCount: 0,
    queuedContainerCreateCount: 1,
    queuedDocumentUpdateCount: 1,
    resetContainerCount: 1,
    resetDocumentCount: 1,
  };
  const mockEngine = createMockEngineClient({
    dispatch: (cmd) => {
      if (cmd.method === "getDeviceEnrollment") {
        return {
          enrollment: {
            chainStateHash: "a".repeat(64),
            chainVersion: 1,
            deviceId: "dev-1",
            encapsulationPublicKey: "enc-pk",
            identityTrustDomain: "https://api.example",
            signingPublicKey: "sig-pk",
            status: "enrolled",
            updatedAt: "2026-04-02T12:00:00.000Z",
            userId: "user-1",
          },
          kind: "deviceEnrollment",
        };
      }
      if (cmd.method === "clearRemoteSyncState") {
        return { kind: "remoteSyncStateCleared", result: clearResult };
      }
      return undefined;
    },
  });
  const setContext = mock(() => undefined);
  const finalizeSpy = spyOn(
    EngineRemoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue({
    organizationId: "rep-org",
    outcome: "finalized",
    rootContainerId: "rep-root",
    userId: "user-1",
  });
  spies.push(
    finalizeSpy,
    spyOn(
      EngineAuthSessionHelpers,
      "ensureAuthenticatedEngineSyncSession",
    ).mockResolvedValue(undefined),
    spyOn(EngineOrgBilling, "loadEngineBilling").mockImplementation(
      async (_client, organizationId) =>
        organizationId === "purged-org"
          ? billingFor("purged-org", "purged")
          : billingFor(organizationId, "active"),
    ),
    spyOn(EngineOrgProvision, "createOrganizationViaEngine").mockResolvedValue({
      containerId: "rep-root",
      organizationId: "rep-org",
    }),
  );

  const result = await recoverEnginePurgedOrganization({
    apiBaseUrl: "https://api.example",
    client: mockEngine.client,
    organizationId: "purged-org",
    organizationProfileName: "Recovered",
    tearleads: createFakeTearleads(setContext),
  });

  expect(result).toEqual({
    containerId: "rep-root",
    organizationId: "rep-org",
    replacedOrganizationId: "purged-org",
    reset: clearResult,
  });
  expect(finalizeSpy).toHaveBeenCalledWith(mockEngine.client, {
    finalizeReplacement: true,
    operation: "createOrganization",
    replacesOrganizationId: "purged-org",
    userId: "user-1",
  });
  expect(setContext).toHaveBeenCalledWith({
    containerId: "rep-root",
    defaultOrganizationId: "rep-org",
    organizationId: "rep-org",
  });
});
