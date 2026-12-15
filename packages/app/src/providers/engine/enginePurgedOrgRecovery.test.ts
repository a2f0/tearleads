import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  PurgedOrganizationRecoveryBillingRequiredError,
  type Tearleads,
} from "@tearleads/client-sdk";
import * as EngineAuthSessionHelpers from "@tearleads/client-sdk/engine-workflows";
import * as EngineOrgBilling from "@tearleads/client-sdk/engine-workflows";
import * as EngineOrgProvision from "@tearleads/client-sdk/engine-workflows";
import * as EngineRemoteWorkflow from "@tearleads/client-sdk/engine-workflows";
import { recoverEnginePurgedOrganization } from "@tearleads/client-sdk/engine-workflows";
import { createMockEngineClient } from "../../../test/helpers/mockEngineClient";
import { billingFixture } from "../../../test/helpers/organizationBillingTestFixtures";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
});

const ENROLLED_RECORD = {
  chainStateHash: "a".repeat(64),
  chainVersion: 1,
  deviceId: "dev-1",
  encapsulationPublicKey: "enc-pk",
  identityTrustDomain: "https://api.example",
  signingPublicKey: "sig-pk",
  status: "enrolled",
  updatedAt: "2026-04-02T12:00:00.000Z",
  userId: "user-1",
};

const EMPTY_CLEAR_RESULT = {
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

function createFakeTearleads(setContext = mock(() => undefined)) {
  const session = {
    captureSignIn: () => () => true,
    organizationId: "purged-org",
    setContext,
    userId: "user-1",
  };
  return {
    session,
    tearleads: {
      identity: { snapshot: { signingKeyPair: null } },
      session,
    } as unknown as Tearleads,
  };
}

function billingFor(
  organizationId: string,
  status: "active" | "local" | "purged",
) {
  const active = status === "active";
  const fixture = billingFixture(active, active, false);
  return { ...fixture.billing, organizationId, status };
}

function stubRecoveryDeps(replacementStatus: "active" | "local") {
  spies.push(
    spyOn(
      EngineAuthSessionHelpers,
      "ensureAuthenticatedEngineSyncSession",
    ).mockResolvedValue(undefined),
    spyOn(EngineOrgBilling, "loadEngineBilling").mockImplementation(
      async (_client, organizationId) =>
        organizationId === "purged-org"
          ? billingFor("purged-org", "purged")
          : billingFor(organizationId, replacementStatus),
    ),
    spyOn(EngineOrgProvision, "createOrganizationViaEngine").mockResolvedValue({
      containerId: "rep-root",
      organizationId: "rep-org",
    }),
  );
}

function createEnrolledEngine(onClear?: () => void) {
  return createMockEngineClient({
    dispatch: (cmd) => {
      if (cmd.method === "getDeviceEnrollment") {
        return { enrollment: ENROLLED_RECORD, kind: "deviceEnrollment" };
      }
      if (cmd.method === "clearRemoteSyncState") {
        onClear?.();
        return { kind: "remoteSyncStateCleared", result: EMPTY_CLEAR_RESULT };
      }
      return undefined;
    },
  });
}

test("throws PurgedOrganizationRecoveryBillingRequiredError before local reset when replacement cannot sync", async () => {
  let clearCount = 0;
  const mockEngine = createEnrolledEngine(() => {
    clearCount += 1;
  });
  stubRecoveryDeps("local");

  await expect(
    recoverEnginePurgedOrganization({
      apiBaseUrl: "https://api.example/v1",
      client: mockEngine.client,
      organizationId: "purged-org",
      organizationProfileName: "Recovered",
      tearleads: createFakeTearleads().tearleads,
    }),
  ).rejects.toBeInstanceOf(PurgedOrganizationRecoveryBillingRequiredError);
  expect(clearCount).toBe(0);
});

test("fails closed when user has no active enrolled device", async () => {
  const mockEngine = createMockEngineClient({
    dispatch: (cmd) =>
      cmd.method === "getDeviceEnrollment"
        ? { enrollment: null, kind: "deviceEnrollment" }
        : undefined,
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
      tearleads: createFakeTearleads().tearleads,
    }),
  ).rejects.toThrow("enrolled user device encryption key");
  expect(provisionSpy).not.toHaveBeenCalled();
});

test("runs clearRemoteSyncState, finalizes replacement, and switches session context", async () => {
  const mockEngine = createEnrolledEngine();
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
  spies.push(finalizeSpy);
  stubRecoveryDeps("active");

  const result = await recoverEnginePurgedOrganization({
    apiBaseUrl: "https://api.example",
    client: mockEngine.client,
    organizationId: "purged-org",
    organizationProfileName: "Recovered",
    tearleads: createFakeTearleads(setContext).tearleads,
  });

  expect(result).toEqual({
    containerId: "rep-root",
    organizationId: "rep-org",
    replacedOrganizationId: "purged-org",
    reset: EMPTY_CLEAR_RESULT,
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

test("surfaces finalize failure without switching context and succeeds on retry", async () => {
  const mockEngine = createEnrolledEngine();
  const setContext = mock(() => undefined);
  let finalizeAttempt = 0;
  const finalizeSpy = spyOn(
    EngineRemoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockImplementation(async () => {
    finalizeAttempt += 1;
    if (finalizeAttempt === 1) {
      throw new Error("network timeout during finalization");
    }
    return {
      organizationId: "rep-org",
      outcome: "finalized",
      rootContainerId: "rep-root",
      userId: "user-1",
    };
  });
  spies.push(finalizeSpy);
  stubRecoveryDeps("active");

  const { tearleads } = createFakeTearleads(setContext);
  await expect(
    recoverEnginePurgedOrganization({
      apiBaseUrl: "https://api.example",
      client: mockEngine.client,
      organizationId: "purged-org",
      tearleads,
    }),
  ).rejects.toThrow("network timeout during finalization");
  expect(setContext).not.toHaveBeenCalled();

  const retried = await recoverEnginePurgedOrganization({
    apiBaseUrl: "https://api.example",
    client: mockEngine.client,
    organizationId: "purged-org",
    tearleads,
  });
  expect(retried?.organizationId).toBe("rep-org");
  expect(finalizeSpy).toHaveBeenCalledTimes(2);
  expect(setContext).toHaveBeenCalledTimes(1);
});

test("still finalizes replacement on server when active org changes after local reset", async () => {
  const setContext = mock(() => undefined);
  const { session, tearleads } = createFakeTearleads(setContext);
  const mockEngine = createEnrolledEngine(() => {
    // User switches to another org while clearRemoteSyncState runs.
    session.organizationId = "other-org";
  });
  const finalizeSpy = spyOn(
    EngineRemoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue({
    organizationId: "rep-org",
    outcome: "finalized",
    rootContainerId: "rep-root",
    userId: "user-1",
  });
  spies.push(finalizeSpy);
  stubRecoveryDeps("active");

  const result = await recoverEnginePurgedOrganization({
    apiBaseUrl: "https://api.example",
    client: mockEngine.client,
    organizationId: "purged-org",
    tearleads,
  });
  expect(result).toBeNull();
  expect(finalizeSpy).toHaveBeenCalledTimes(1);
  expect(setContext).not.toHaveBeenCalled();
});
