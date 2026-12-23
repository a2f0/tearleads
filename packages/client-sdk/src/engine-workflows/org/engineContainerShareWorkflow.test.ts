import { describe, expect, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { ContainerContentsStoreRuntime } from "../../client";
import { GroupShareNameMismatchError } from "../../data/principals/principalMutationJournalRecord";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../engine";
import { hasValidExtraMethodPayload } from "../../sqlite/engine-worker/coLocatedRustEngineExtraValidators";
import { syncedContainerDocumentObjectSyncState } from "../../workflows/container-contents/syncState";
import { createEngineContainerStoreOperations } from "../containers/engineContainerContentsOps";
import { runEngineShareContainerWithGroup } from "./engineContainerShareWorkflow";

const ORG_ID = "11111111-2222-4333-8444-555555555555";
const FOLDER_ID = "folder-1";
const GROUP_ID = "group-1";
const METADATA_FOLDER_ID = "metadata-folder";
const STATE_HASH = "c".repeat(64);
const API_BASE_URL = "https://api.tearleads.test/v1/extra";
const CANONICAL_ORIGIN = "https://api.tearleads.test";
const METADATA_SLOT = await deriveOrganizationMetadataContainerSystemSlot({
  organizationId: ORG_ID,
});

type RecordIncidentInput = Extract<
  EngineClientCommand,
  { readonly method: "recordSecurityIncident" }
>["input"];

const EXPECTED_INCIDENT: RecordIncidentInput = {
  code: "object_mismatch",
  objectId: FOLDER_ID,
  objectKind: "container",
  operation: "container.share.group",
  organizationId: ORG_ID,
  trustDomain: CANONICAL_ORIGIN,
};

async function makeAuthorRuntime() {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  return {
    auth: {
      isAuthenticated: true,
      organizationId: ORG_ID,
      rootContainerId: "root-1",
      userId: "user-alice",
    },
    crypto: {
      encapsulationKeyPair,
      signingFingerprint,
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
  } satisfies Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
}

const AUTHOR_RUNTIME = await makeAuthorRuntime();

function makeCurrentBundle(groupKemB64: string, groupKemFp: string) {
  const zeroHash = "0".repeat(64);
  return {
    currentGrants: [{ accessLevel: "read", containerId: FOLDER_ID }],
    currentMemberEnvelopes: {
      envelopes: [],
      epoch: 1,
      principalId: GROUP_ID,
      principalType: "group",
      stateHash: STATE_HASH,
    },
    currentPayload: { ciphertext: "e30=" },
    currentProjection: [],
    currentState: {
      createdAt: "2026-01-01T00:00:00.000Z",
      encapsulationPublicKey: groupKemB64,
      externalAuthority: null,
      grantCount: 1,
      grantRoot: zeroHash,
      keyEpoch: 1,
      keyFingerprint: groupKemFp,
      memberCount: 1,
      memberEnvelopesRoot: zeroHash,
      membershipMode: "projection",
      membershipRoot: zeroHash,
      payloadCiphertextHash: zeroHash,
      prevStateHash: null,
      principalId: GROUP_ID,
      principalType: "group",
      projectionRoot: zeroHash,
      signature: "sig",
      signedAt: "2026-01-01T00:00:00.000Z",
      signerDeviceId: "root",
      signerUserId: "user-alice",
      signerUserKeyFingerprint: zeroHash,
      stateHash: STATE_HASH,
      version: 1,
    },
  };
}

function makeSyncStatus(
  lastWorkflowResult: EngineWasmSyncStatus["lastWorkflowResult"],
  pendingHttpRequestId: number | null,
): EngineWasmSyncStatus {
  return {
    activeForegroundWorkflowIds: [],
    activeHttpRequestIds: [],
    authenticated: true,
    effects: [],
    lastWorkflowResult,
    lifecycle: "active",
    pendingHttpRequestId,
  } as unknown as EngineWasmSyncStatus;
}

interface HarnessOptions {
  readonly groupRole: string | null;
  readonly hasMetadataContainer?: boolean | undefined;
  readonly includeCurrentBundle?: boolean | undefined;
  readonly openGroupNameError?: Error | undefined;
  readonly recordIncidentError?: Error | undefined;
  readonly signedGroupName?: string | undefined;
}

async function createGroupShareHarness(options: HarnessOptions) {
  const groupKem = generateKemSeedAndKeyPair();
  const groupKemB64 = bytesToBase64(groupKem.publicKey);
  const groupKemFp = await toFingerprint(groupKem.publicKey);
  const commands: EngineClientCommand[] = [];
  const incidents: RecordIncidentInput[] = [];
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  let requestId = 100;

  const emitStatus = (
    id: number,
    lastWorkflowResult: EngineWasmSyncStatus["lastWorkflowResult"],
  ) => {
    const status = makeSyncStatus(lastWorkflowResult, null);
    queueMicrotask(() => {
      for (const listener of listeners) listener(status);
    });
    return { kind: "syncStatus" as const, status: makeSyncStatus(null, id) };
  };

  const client = {
    async dispatch(
      command: EngineClientCommand,
    ): Promise<EngineClientCommandResult> {
      commands.push(command);
      switch (command.method) {
        case "getDeviceEnrollment":
          return { enrollment: null, kind: "deviceEnrollment" };
        case "getOrgReadModel":
          return {
            kind: "orgReadModel",
            readModel: {
              appliedCursor: "cursor-1",
              dataUsage: null,
              directoryUsers: [],
              grants: [],
              groupMembers: [],
              groups: [
                {
                  createdAt: "2026-01-01T00:00:00Z",
                  groupId: GROUP_ID,
                  isBuiltin: false,
                  keyEpoch: 1,
                  keyFingerprint: groupKemFp,
                  memberCount: 1,
                  membersStateHash: null,
                  name: "Listed Name",
                  sortOrder: 0,
                  stateHash: STATE_HASH,
                  stateVersion: 1,
                },
              ],
              organizationId: ORG_ID,
              paused: false,
              state: null,
            },
          };
        case "listContainers":
          return {
            containers:
              options.hasMetadataContainer === false
                ? []
                : [
                    {
                      claimedSystemSlot: null,
                      id: METADATA_FOLDER_ID,
                      organizationId: ORG_ID,
                      systemSlot: METADATA_SLOT,
                    },
                  ],
            kind: "containers",
          } as unknown as EngineClientCommandResult;
        case "openGroupName":
          if (options.openGroupNameError) throw options.openGroupNameError;
          return {
            kind: "groupNameOpened",
            name: options.signedGroupName ?? "Everyone",
          };
        case "recordSecurityIncident":
          incidents.push(command.input);
          expect(
            hasValidExtraMethodPayload(
              command as unknown as Record<string, unknown>,
              "recordSecurityIncident",
            ),
          ).toBe(true);
          if (options.recordIncidentError) throw options.recordIncidentError;
          return { incident: null, kind: "securityIncidentRecorded" };
        case "remoteOrgWorkflow": {
          const id = ++requestId;
          const bundle =
            options.includeCurrentBundle === false
              ? {}
              : { currentBundle: makeCurrentBundle(groupKemB64, groupKemFp) };
          const role =
            options.groupRole === null ? {} : { groupRole: options.groupRole };
          const data =
            command.input.operation === "loadPolicyHistory"
              ? {
                  ...bundle,
                  ...role,
                  head: {
                    encapsulationPublicKey: groupKemB64,
                    keyEpoch: 1,
                    keyFingerprint: groupKemFp,
                    memberUserIds: ["user-alice"],
                    stateHash: STATE_HASH,
                    version: 1,
                  },
                }
              : {};
          return emitStatus(id, {
            data,
            kind: "remoteOrgWorkflow",
            ok: true,
            operation: command.input.operation,
            requestId: id,
          });
        }
        case "syncQueryContainerProjections": {
          const id = ++requestId;
          const targetId = command.containerIds[0] ?? "";
          const metaState = {
            containerId: METADATA_FOLDER_ID,
            organizationId: ORG_ID,
            systemSlot: METADATA_SLOT,
          };
          const projection =
            targetId === METADATA_FOLDER_ID
              ? { path: [{ state: metaState }] }
              : { containerId: targetId, version: 1 };
          return emitStatus(id, {
            kind: "containerProjectionsQuery",
            ok: true,
            requestId: id,
            results: [
              {
                containerId: targetId,
                kind: "projection",
                metadataDocument: null,
                metadataDocumentFailure: null,
                projection,
              },
            ],
          });
        }
        case "remoteContainerMutation": {
          const id = ++requestId;
          return emitStatus(id, {
            data: { shared: true },
            kind: "remoteContainerMutation",
            ok: true,
            operation: command.input.operation,
            requestId: id,
          });
        }
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
    },
    onSyncStatus(listener: (status: EngineWasmSyncStatus) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as EngineClient;

  return { client, commands, incidents };
}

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
      readonly [string, string, string, Partial<HarnessOptions>?]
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
      const harness = await createGroupShareHarness({ groupRole, ...extra });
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
    const harness = await createGroupShareHarness({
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
    const missingMetadata = await createGroupShareHarness({
      groupRole: "custom",
      hasMetadataContainer: false,
    });
    await expect(
      share(missingMetadata.client, runtime, "Engineering"),
    ).rejects.toThrow("has not been discovered");
    expect(missingMetadata.incidents).toEqual([]);

    const unreadableName = await createGroupShareHarness({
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
      const harness = await createGroupShareHarness(unverified);
      expect(await share(harness.client, runtime, "Engineering")).toBe(false);
      expect(harness.incidents).toEqual([]);
    }

    const matching = await createGroupShareHarness({
      groupRole: "custom",
      signedGroupName: "Engineering",
    });
    expect(await share(matching.client, runtime, "  engineering  ")).toBe(true);
    expect(matching.incidents).toEqual([]);
  });

  test("store shareWithGroup rethrows GroupShareNameMismatchError and logs benign errors as false", async () => {
    const mismatchHarness = await createGroupShareHarness({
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

    const benignHarness = await createGroupShareHarness({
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
