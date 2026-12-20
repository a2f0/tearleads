import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { createMockEngineClient } from "../../../test/helpers/mockEngineClient";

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
