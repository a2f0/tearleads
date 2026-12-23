import { describe, expect, test } from "bun:test";
import {
  API_BASE_URL,
  AUTHOR_RUNTIME,
  createGroupEngine,
  EXPECTED_INCIDENT,
  FOLDER_ID,
  GROUP_ID,
  type GroupEngineOptions,
  ORG_ID,
} from "../../../test/helpers/client/signedGroupTestEngine";
import type { ContainerContentsStoreRuntime } from "../../client";
import { GroupShareNameMismatchError } from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import { syncedContainerDocumentObjectSyncState } from "../../workflows/container-contents/syncState";
import { createEngineContainerStoreOperations } from "../containers/engineContainerContentsOps";
import { runEngineShareContainerWithGroup } from "./engineContainerShareWorkflow";

function share(
  client: EngineClient,
  runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">,
  expectedGroupName: string,
) {
  return runEngineShareContainerWithGroup({
    accessLevel: "read",
    apiBaseUrl: API_BASE_URL,
    client,
    containerId: FOLDER_ID,
    expectedGroupName,
    groupId: GROUP_ID,
    organizationId: ORG_ID,
    runtime,
  });
}

describe("runEngineShareContainerWithGroup security incidents", () => {
  const runtime = AUTHOR_RUNTIME;
  test("records an incident once and refuses on built-in, custom, and forbidden-character mismatches", async () => {
    const nameMismatch =
      "Container share group name does not match the signed group policy";
    const forbidden =
      "Container share group name contains control or format characters";
    const cases: ReadonlyArray<
      readonly [string, string, string, Partial<GroupEngineOptions>?]
    > = [
      ["admins", "Engineering", nameMismatch],
      ["members", "Admins", nameMismatch],
      ["custom", "Executives", nameMismatch, { signedGroupName: "Everyone" }],
      [
        "custom",
        "Engineering\u200b",
        forbidden,
        { signedGroupName: "Engineering" },
      ],
      [
        "custom",
        "Engineering",
        forbidden,
        { signedGroupName: "Engineering\u200b" },
      ],
      ["admins", "Admins\u202e", forbidden],
      ["custom", "Admins", nameMismatch, { hasMetadataContainer: false }],
    ];

    for (const [
      groupRole,
      expectedGroupName,
      expectedMessage,
      extra,
    ] of cases) {
      const harness = await createGroupEngine({ groupRole, ...extra });
      await expect(
        share(harness.client, runtime, expectedGroupName),
      ).rejects.toMatchObject({
        code: "object_mismatch",
        message: expectedMessage,
        name: "GroupShareNameMismatchError",
      });
      expect(harness.incidents).toEqual([EXPECTED_INCIDENT]);
      expect(
        harness.commands.filter(
          (c) =>
            c.method === "remoteOrgWorkflow" &&
            c.input.operation === "loadPolicyHistory",
        ),
      ).toHaveLength(1);
      expect(
        harness.commands.some((c) => c.method === "remoteContainerMutation"),
      ).toBe(false);
    }
  });

  test("still refuses with GroupShareNameMismatchError when recording the incident fails", async () => {
    const harness = await createGroupEngine({
      groupRole: "custom",
      recordIncidentError: new Error("SQLITE_BUSY"),
      signedGroupName: "Everyone",
    });

    await expect(
      share(harness.client, runtime, "Executives"),
    ).rejects.toBeInstanceOf(GroupShareNameMismatchError);
    expect(harness.incidents).toEqual([EXPECTED_INCIDENT]);
    expect(
      harness.commands.some((c) => c.method === "remoteContainerMutation"),
    ).toBe(false);
  });

  test("does not record an incident on benign name-read failures, unverified history, or a matching custom name", async () => {
    const missingMetadata = await createGroupEngine({
      groupRole: "custom",
      hasMetadataContainer: false,
    });
    await expect(
      share(missingMetadata.client, runtime, "Engineering"),
    ).rejects.toThrow("has not been discovered");
    expect(missingMetadata.incidents).toEqual([]);

    const unreadableName = await createGroupEngine({
      groupRole: "custom",
      openGroupNameError: new Error("[group_name_unreadable] key unavailable"),
    });
    await expect(
      share(unreadableName.client, runtime, "Engineering"),
    ).rejects.toThrow("group_name_unreadable");
    expect(unreadableName.incidents).toEqual([]);

    for (const unverified of [
      { groupRole: null },
      { groupRole: "custom", includeCurrentBundle: false },
    ]) {
      const harness = await createGroupEngine(unverified);
      expect(await share(harness.client, runtime, "Engineering")).toBe(false);
      expect(harness.incidents).toEqual([]);
    }

    const matching = await createGroupEngine({
      groupRole: "custom",
      signedGroupName: "Engineering",
    });
    expect(await share(matching.client, runtime, "  engineering  ")).toBe(true);
    expect(matching.incidents).toEqual([]);
  });

  test("store shareWithGroup rethrows GroupShareNameMismatchError and logs benign errors as false", async () => {
    const mismatchHarness = await createGroupEngine({
      groupRole: "custom",
      signedGroupName: "Everyone",
    });
    const logged: Array<[string | Error, unknown]> = [];
    const makeOps = (client: EngineClient) =>
      createEngineContainerStoreOperations({
        client,
        findFreshNodeOrFallback: async (_id, fallback) => fallback,
        getApiBaseUrl: () => API_BASE_URL,
        getNodes: () => [
          {
            effectiveAccessLevel: "admin",
            icon: null,
            id: FOLDER_ID,
            kind: "container",
            name: "Plans",
            organizationId: ORG_ID,
            parentId: null,
            syncState: syncedContainerDocumentObjectSyncState,
            systemSlot: null,
          },
        ],
        getReady: () => true,
        getRuntime: () => runtime as unknown as ContainerContentsStoreRuntime,
        getSummary: () => undefined,
        listSummaries: () => [],
        logError: (message, cause) => {
          logged.push([message, cause]);
        },
        refreshLocalContainers: async () => undefined,
      });

    await expect(
      makeOps(mismatchHarness.client).shareWithGroup(
        FOLDER_ID,
        GROUP_ID,
        "read",
        { expectedGroupName: "Executives" },
      ),
    ).rejects.toBeInstanceOf(GroupShareNameMismatchError);
    expect(mismatchHarness.incidents).toEqual([EXPECTED_INCIDENT]);
    expect(logged).toEqual([]);

    const benignHarness = await createGroupEngine({
      groupRole: "custom",
      hasMetadataContainer: false,
    });
    expect(
      await makeOps(benignHarness.client).shareWithGroup(
        FOLDER_ID,
        GROUP_ID,
        "read",
        { expectedGroupName: "Engineering" },
      ),
    ).toBe(false);
    expect(benignHarness.incidents).toEqual([]);
    expect(logged).toHaveLength(1);
  });
});
