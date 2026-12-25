import { expect } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { ContainerContentsStoreRuntime } from "../../../src/client";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../../src/engine";
import { hasValidExtraMethodPayload } from "../../../src/sqlite/engine-worker/coLocatedRustEngineExtraValidators";

export const ORG_ID = "11111111-2222-4333-8444-555555555555";
export const FOLDER_ID = "folder-1";
export const GROUP_ID = "group-1";
const METADATA_FOLDER_ID = "metadata-folder";
export const STATE_HASH = "c".repeat(64);
export const API_BASE_URL = "https://api.tearleads.test/v1/extra";
const CANONICAL_ORIGIN = "https://api.tearleads.test";
const METADATA_SLOT = await deriveOrganizationMetadataContainerSystemSlot({
  organizationId: ORG_ID,
});

type RecordIncidentInput = Extract<
  EngineClientCommand,
  { readonly method: "recordSecurityIncident" }
>["input"];

export const EXPECTED_INCIDENT: RecordIncidentInput = {
  code: "object_mismatch",
  objectId: FOLDER_ID,
  objectKind: "container",
  operation: "container.share.group",
  organizationId: ORG_ID,
  trustDomain: CANONICAL_ORIGIN,
};

const READ_MODEL_STATE = {
  cursor: "cursor-1",
  memberGroupId: "members",
  memberGroupStateHash: null,
  organizationId: ORG_ID,
  organizationKeyEpoch: 1,
  organizationKeyFingerprint: null,
  organizationMemberCount: 1,
  organizationStateHash: null,
  organizationStateVersion: 1,
  profileDocumentId: null,
  updatedAt: "2026-01-01T00:00:00Z",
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

export const AUTHOR_RUNTIME = await makeAuthorRuntime();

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

export interface GroupEngineOptions {
  readonly groupRole: string | null;
  readonly hasMetadataContainer?: boolean | undefined;
  /** Whether the organization has been synced. */
  readonly hasReadModel?: boolean | undefined;
  readonly includeCurrentBundle?: boolean | undefined;
  readonly openGroupNameError?: Error | undefined;
  readonly recordIncidentError?: Error | undefined;
  readonly signedGroupName?: string | undefined;
}

/** An engine that holds one group, whose signed name it can open or not. */
export async function createGroupEngine(options: GroupEngineOptions) {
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
                  nameUnreadable: false,
                  sortOrder: 0,
                  stateHash: STATE_HASH,
                  stateVersion: 1,
                },
              ],
              organizationId: ORG_ID,
              paused: false,
              state: options.hasReadModel ? READ_MODEL_STATE : null,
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
