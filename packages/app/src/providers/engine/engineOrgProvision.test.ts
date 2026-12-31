import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";

afterEach(() => mock.restore());

function createWith(data: Readonly<Record<string, unknown>>) {
  spyOn(
    engineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockResolvedValue(undefined);
  spyOn(engineWorkflows, "runEngineRemoteOrgWorkflow").mockResolvedValue(data);
  const tearleads = {
    identity: { snapshot: { signingKeyPair: null } },
    session: { captureSignIn: () => () => true, userId: "user-1" },
  } as unknown as Tearleads;
  return engineWorkflows.createOrganizationViaEngine(
    createMockEngineClient().client,
    tearleads,
    "https://api.example/v1",
  );
}

test.each([
  ["device_removed", "this device was removed from the user's devices"],
  ["user_key_behind", "the state held for user user-1 is stale"],
])("the app hears why no organization was created: %s", async (code, error) => {
  await expect(
    createWith({ code, error, outcome: "failed" }),
  ).rejects.toMatchObject({ errorCode: code, message: error });
});

test("an organization that the server did not create is not returned", async () => {
  expect(await createWith({ outcome: "failed", status: 503 })).toBeNull();
});

test("only prepareStoreRestoreOrganization sets nativeSubscriptionRestore", async () => {
  spyOn(
    engineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockResolvedValue(undefined);
  const runWorkflow = spyOn(
    engineWorkflows,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue({
    organizationId: "org-new",
    rootContainerId: "root-new",
  });
  const tearleads = {
    identity: { snapshot: { signingKeyPair: null } },
    session: { captureSignIn: () => () => true, userId: "user-1" },
  } as unknown as Tearleads;
  const client = createMockEngineClient().client;

  await engineWorkflows.createOrganizationViaEngine(
    client,
    tearleads,
    "https://api.example/v1",
    { organizationProfileName: "Plain" },
  );
  expect(runWorkflow.mock.calls[0]?.[1]).not.toHaveProperty(
    "nativeSubscriptionRestore",
  );

  const restored = await engineWorkflows.prepareStoreRestoreOrganization(
    client,
    tearleads,
    "https://api.example/v1",
    "Restored Subscription",
  );
  expect(restored).toEqual({
    containerId: "root-new",
    organizationId: "org-new",
  });
  expect(runWorkflow.mock.calls[1]?.[1]).toMatchObject({
    nativeSubscriptionRestore: true,
    operation: "provisionOrganization",
    organizationProfileName: "Restored Subscription",
    userId: "user-1",
  });
});

test("completeStoreRestoreOrganization removes the attempt only while signed in", async () => {
  spyOn(
    engineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockResolvedValue(undefined);
  let active = true;
  const runWorkflow = spyOn(
    engineWorkflows,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue({
    organizationId: "org-restored",
    outcome: "finalized",
    removed: true,
  });
  const tearleads = {
    identity: { snapshot: { signingKeyPair: null } },
    session: { captureSignIn: () => () => active, userId: "user-1" },
  } as unknown as Tearleads;
  const client = createMockEngineClient().client;

  expect(
    await engineWorkflows.completeStoreRestoreOrganization(
      client,
      tearleads,
      "https://api.example/v1",
      "org-restored",
    ),
  ).toBe(true);
  expect(runWorkflow).toHaveBeenCalledWith(client, {
    finalizeReplacement: true,
    nativeSubscriptionRestore: true,
    operation: "createOrganization",
    organizationId: "org-restored",
    userId: "user-1",
  });

  runWorkflow.mockResolvedValueOnce({
    organizationId: "org-restored",
    outcome: "finalized",
    removed: false,
  });
  expect(
    await engineWorkflows.completeStoreRestoreOrganization(
      client,
      tearleads,
      "https://api.example/v1",
      "org-restored",
    ),
  ).toBe(false);

  active = false;
  expect(
    await engineWorkflows.completeStoreRestoreOrganization(
      client,
      tearleads,
      "https://api.example/v1",
      "org-restored",
    ),
  ).toBe(false);
});

test("provisionOrganization aborts before dispatch if sign-in changes during sync setup", async () => {
  let active = true;
  let currentUserId = "user-1";
  let currentSnapshot = { signingKeyPair: null };
  spyOn(
    engineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockImplementation(async () => {
    active = false;
  });
  const runWorkflow = spyOn(
    engineWorkflows,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue({
    organizationId: "org-stale",
    rootContainerId: "root-stale",
  });
  const tearleads = {
    get identity() {
      return { snapshot: currentSnapshot };
    },
    session: {
      captureSignIn: () => () => active,
      get userId() {
        return currentUserId;
      },
    },
  } as unknown as Tearleads;
  const client = createMockEngineClient().client;

  expect(
    await engineWorkflows.prepareStoreRestoreOrganization(
      client,
      tearleads,
      "https://api.example/v1",
      "Restored Subscription",
    ),
  ).toBeNull();
  expect(runWorkflow).not.toHaveBeenCalled();

  active = true;
  spyOn(
    engineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockImplementation(async () => {
    currentUserId = "user-2";
    currentSnapshot = { signingKeyPair: null };
  });
  expect(
    await engineWorkflows.createOrganizationViaEngine(
      client,
      tearleads,
      "https://api.example/v1",
      { organizationProfileName: "Plain" },
    ),
  ).toBeNull();
  expect(runWorkflow).not.toHaveBeenCalled();
});
