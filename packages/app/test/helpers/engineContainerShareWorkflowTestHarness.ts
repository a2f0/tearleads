import type {
  ContainerContentsStoreRuntime,
  EngineClientCommand,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { runEngineShareContainerWithUser } from "@tearleads/client-sdk/engine-workflows";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "./engineIntegrationHarness";

export async function createAuthorRuntime(
  userId: string,
  options?: { readonly enrolledDevice?: boolean | undefined },
) {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const deviceSigning = options?.enrolledDevice
    ? generateSigningSeedAndKeyPair()
    : null;
  const deviceFingerprint = deviceSigning
    ? await toFingerprint(deviceSigning.signingPublicKey)
    : null;
  const enrollment: EngineDeviceEnrollmentSummary | null = deviceSigning
    ? {
        chainStateHash: "c".repeat(64),
        chainVersion: 2,
        deviceId: "laptop-1",
        encapsulationPublicKey: "",
        identityTrustDomain: "https://api.tearleads.test",
        keyEpochCount: 1,
        signingPublicKey: bytesToBase64(deviceSigning.signingPublicKey),
        status: "enrolled",
        updatedAt: "2026-01-01T00:00:00.000Z",
        userId,
      }
    : null;
  const runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto"> = {
    auth: {
      isAuthenticated: true,
      organizationId: "org-1",
      rootContainerId: "root-1",
      userId,
    },
    crypto: {
      encapsulationKeyPair,
      signingFingerprint,
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
  };
  return {
    deviceFingerprint,
    encapsulationKeyPair,
    enrollment,
    runtime,
    signingFingerprint,
    signingKeyPair,
  };
}

export function makeOrgReadModelResult(input: {
  readonly appliedCursor?: string | null;
  readonly directoryUsers?: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }>;
  readonly groups?: ReadonlyArray<{
    readonly groupId: string;
    readonly name: string;
    readonly stateHash: string;
  }>;
}): EngineClientCommandResult {
  return {
    kind: "orgReadModel",
    readModel: {
      appliedCursor: input.appliedCursor ?? null,
      dataUsage: null,
      directoryUsers: (input.directoryUsers ?? []).map((u, idx) => ({
        createdAt: "2026-01-01T00:00:00Z",
        disabledAt: null,
        disabledByUserId: null,
        encapsulationKeyFingerprint: null,
        isPersonalOrganizationOwner: false,
        joinedAt: null,
        leaveRequest: null,
        profileDocumentId: null,
        signingKeyFingerprint: u.signingKeyFingerprint,
        sortOrder: idx,
        status: "active",
        twoFactorRequired: false,
        updatedAt: "2026-01-01T00:00:00Z",
        userId: u.userId,
      })),
      grants: [],
      groupMembers: [],
      groups: (input.groups ?? []).map((g, idx) => ({
        createdAt: "2026-01-01T00:00:00Z",
        groupId: g.groupId,
        isBuiltin: false,
        keyEpoch: null,
        keyFingerprint: null,
        memberCount: null,
        membersStateHash: null,
        name: g.name,
        nameUnreadable: false,
        sortOrder: idx,
        stateHash: g.stateHash,
        stateVersion: null,
      })),
      organizationId: "org-1",
      paused: false,
      state: null,
    },
  };
}

export function createShareWorkflowHarness(input: {
  readonly containerId: string;
  readonly directoryUsers?: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }>;
  readonly enrollment?: EngineDeviceEnrollmentSummary | null;
  readonly onExtraCommand?: (
    cmd: EngineClientCommand,
  ) => EngineClientCommandResult;
  readonly onWorkflow: NonNullable<
    Parameters<typeof createWorkflowTransportHarness>[0]["onWorkflow"]
  >;
}) {
  let reqId = 500;
  const harness = createWorkflowTransportHarness({
    onCommand(cmd) {
      if (cmd.method === "syncQueryContainerProjections") {
        const id = ++reqId;
        queueMicrotask(() => {
          harness.emitSyncStatus(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                kind: "containerProjectionsQuery",
                ok: true,
                requestId: id,
                results: [
                  {
                    containerId: input.containerId,
                    kind: "projection",
                    metadataDocument: null,
                    metadataDocumentFailure: null,
                    projection: { containerId: input.containerId, version: 1 },
                  },
                ],
              },
              pendingHttpRequestId: null,
            }),
          );
        });
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: id }),
        };
      }
      if (cmd.method === "getDeviceEnrollment") {
        return {
          enrollment: input.enrollment ?? null,
          kind: "deviceEnrollment",
        };
      }
      if (input.onExtraCommand) return input.onExtraCommand(cmd);
      if (cmd.method === "getOrgReadModel") {
        return makeOrgReadModelResult({
          directoryUsers: input.directoryUsers ?? [],
        });
      }
      throw new Error(`Unexpected command: ${cmd.method}`);
    },
    onWorkflow: input.onWorkflow,
  });
  return harness;
}

export async function createTestUserKeys() {
  const signing = generateSigningSeedAndKeyPair();
  const rootKem = generateKemSeedAndKeyPair();
  const epochKem = generateKemSeedAndKeyPair();
  const signingFp = await toFingerprint(signing.signingPublicKey);
  return {
    epochKemFp: await toFingerprint(epochKem.publicKey),
    epochKemPkB64: bytesToBase64(epochKem.publicKey),
    importData: {
      encapsulationKeyFingerprint: await toFingerprint(rootKem.publicKey),
      encapsulationPublicKey: bytesToBase64(rootKem.publicKey),
      signingKeyFingerprint: signingFp,
      signingPublicKey: bytesToBase64(signing.signingPublicKey),
    },
    signingFp,
  };
}

export function makeDeviceStateData(
  epoch: number,
  stateHash: string,
  kemFp: string,
  kemPkB64: string,
) {
  return {
    headKeyEpoch: epoch,
    headStateHash: stateHash,
    headUserEncryptionKeyFingerprint: kemFp,
    headUserEncryptionPublicKey: kemPkB64,
    present: true,
  };
}

export function shareWithBob(
  client: ReturnType<typeof createShareWorkflowHarness>["client"],
  runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">,
  accessLevel: "read" | "write" = "read",
) {
  return runEngineShareContainerWithUser({
    accessLevel,
    apiBaseUrl: "https://api.tearleads.test",
    client,
    containerId: "folder-1",
    organizationId: "org-1",
    runtime,
    userId: "user-bob",
  });
}
