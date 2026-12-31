import {
  createDirectEngineTransport,
  createEngineClient,
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type EngineWasmSyncStatus,
  type Tearleads,
} from "@tearleads/client-sdk";
import { readRecordField } from "@tearleads/client-sdk/engine-workflows";
import type {
  EngineOpenIdentityKeyPairsInput,
  EngineOrgReadModelResult,
  EngineWasmRemoteWorkflowKind,
} from "@tearleads/core/engine-wasm";
import { openNativeMemoryEngine } from "@tearleads/core/native";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import {
  APP_HOST_PROFILES,
  type CreateEngineClientOptions,
} from "../../src/host/AppHostConfig";
import type { TestSyncNetwork } from "./engine/testSyncNetwork";
import { withManualIdentity } from "./identity/manualIdentityProfile";
import { createHostConfigForTest } from "./testHostConfig";

export function createRustEngineHostConfigForTest(
  createEngineClientFactory: (
    options: CreateEngineClientOptions,
  ) => Promise<EngineClient>,
) {
  return createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: createEngineClientFactory,
    disableLocalIdentityPersistence: true,
    profile: withManualIdentity(APP_HOST_PROFILES.app),
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "wss://api.example.test/events",
  });
}

/**
 * Opens an `EngineClient` on a native in-memory engine, for one session: the
 * database and its blobs are gone once the client closes. A test that reopens
 * a vault uses `createInMemoryEngineClientFactory`.
 */
export async function openEngineClientForTest(options?: {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly migrate?: boolean | undefined;
  readonly runtimePeerSeed?: string | undefined;
  readonly syncNetwork?: TestSyncNetwork | undefined;
}): Promise<EngineClient> {
  const allowLocalSeeding = options?.allowLocalSeeding === true;
  const host = openNativeMemoryEngine({
    ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    blobEncryption: {
      key: new Uint8Array(32).fill(0x5a),
      namespace: "wave7b-wasm-test",
    },
    runtimePeerSeed: options?.runtimePeerSeed ?? "wave7b-test-peer",
  });
  if (options?.migrate !== false) {
    try {
      host.migrateSchema();
    } catch (error) {
      host.close();
      throw error;
    }
  }
  return createEngineClient(
    createDirectEngineTransport(host, {
      ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
      ...(options?.syncNetwork ? { syncNetwork: options.syncNetwork } : {}),
      closeHostOnClose: true,
    }),
  );
}

export interface WorkflowCompletionSpec {
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly error?: string | undefined;
  readonly errorCode?: string | null | undefined;
  readonly ok: boolean;
  readonly sensitiveData?: Readonly<Record<string, unknown>> | undefined;
  readonly serverMayHaveCommitted?: boolean | undefined;
  readonly status?: number | null | undefined;
}

export interface WorkflowTransportHarness {
  readonly client: EngineClient;
  readonly commands: EngineClientCommand[];
  readonly emitInvalidate: (slices: ReadonlyArray<string>) => void;
  readonly emitSyncStatus: (status: EngineWasmSyncStatus) => void;
}

function makeDeviceEnrollmentFixture(overrides: {
  readonly deviceId: string;
  readonly identityTrustDomain: string;
  readonly status: "enrolled" | "pending" | "removed";
  readonly userId: string;
}) {
  return {
    chainStateHash: "chain-hash-1",
    chainVersion: 1,
    deviceId: overrides.deviceId,
    encapsulationKeyFingerprint: "enc-fp",
    encapsulationPublicKey: "enc-pub",
    identityTrustDomain: overrides.identityTrustDomain,
    signingKeyFingerprint: "sig-fp",
    signingPublicKey: "sig-pub",
    status: overrides.status,
    updatedAt: "2026-01-01T00:00:00Z",
    userId: overrides.userId,
  };
}

export function makeEnrolledDeviceCommandHandler(
  deviceId = "paired-dev-1",
): (command: EngineClientCommand) => EngineClientCommandResult {
  return (command) => {
    if (command.method === "syncStatus") {
      return { kind: "syncStatus", status: makeBaseSyncStatus() };
    }
    if (command.method === "getDeviceEnrollment") {
      return {
        enrollment: makeDeviceEnrollmentFixture({
          deviceId,
          identityTrustDomain: command.identityTrustDomain,
          status: "enrolled",
          userId: command.userId,
        }),
        kind: "deviceEnrollment",
      };
    }
    return { kind: "closed" };
  };
}

export function makeInspectPairingDataFixture(overrides?: {
  readonly commitmentHex?: string;
  readonly deviceId?: string;
  readonly pairingId?: string;
  readonly sasCode?: string;
}) {
  return {
    commitmentHex: overrides?.commitmentHex ?? "commit-1",
    descriptor: { os: "macOS", platform: "desktop" as const },
    deviceId: overrides?.deviceId ?? "dev-new",
    encapsulationKeyFingerprint: "enc-1",
    expiresAt: "2026-12-31T00:00:00Z",
    pairingId: overrides?.pairingId ?? "pair-1",
    sasCode: overrides?.sasCode ?? "123456",
    signingKeyFingerprint: "sig-1",
  };
}

export function makeOrgReadModelUserFixture(
  overrides: Partial<EngineOrgReadModelResult["directoryUsers"][number]> = {},
): EngineOrgReadModelResult["directoryUsers"][number] {
  return {
    createdAt: "2026-01-01T00:00:00Z",
    disabledAt: null,
    disabledByUserId: null,
    displayName: null,
    encapsulationKeyFingerprint: "enc-fp-1",
    isPersonalOrganizationOwner: true,
    joinedAt: "2026-01-01T00:00:00Z",
    leaveRequest: null,
    profileDocumentId: null,
    signingKeyFingerprint: "sig-fp-1",
    status: "active",
    twoFactorRequired: false,
    updatedAt: "2026-01-01T00:00:00Z",
    userId: "user-1",
    ...overrides,
  };
}

export function makeOrgReadModelStateFixture(
  profileDocumentId: string | null = null,
) {
  return {
    cursor: "cur-1",
    memberGroupId: "grp-members",
    memberGroupStateHash: "hash-m1",
    organizationId: "org-1",
    organizationKeyEpoch: 1,
    organizationKeyFingerprint: "org-fp-1",
    organizationMemberCount: 1,
    organizationStateHash: "org-hash-1",
    organizationStateVersion: 1,
    profileDocumentId,
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

export function makeBaseSyncStatus(
  overrides: Partial<EngineWasmSyncStatus> = {},
): EngineWasmSyncStatus {
  return {
    authenticated: true,
    credentialsInstalled: true,
    effects: [],
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "acknowledged",
    treeReady: true,
    ...overrides,
  };
}

export async function createTestTearleads(options?: {
  readonly authenticated?: boolean | undefined;
  readonly containerId?: string | null | undefined;
  readonly isRoot?: boolean | undefined;
  readonly organizationId?: string | null | undefined;
  readonly userId?: string | null | undefined;
}): Promise<Tearleads> {
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
    blobStoreFactory: () => createMemoryBlobStore(),
  });
  const seedPhrase = createIdentitySeedPhrase();
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  await tearleads.identity.setKeyPairs({
    encapsulationKeyPair,
    seedPhrase,
    signingKeyPair,
  });
  if (options?.authenticated) {
    tearleads.session.setContext({
      authToken: "test-token",
      containerId: options.containerId ?? "root-container-1",
      defaultOrganizationId: options.organizationId ?? "org-1",
      isAuthenticated: true,
      isRoot: options.isRoot === true,
      organizationId: options.organizationId ?? "org-1",
      userId: options.userId ?? "user-1",
    });
  }
  return tearleads;
}

export async function createMockIdentityOpenedResult(
  keyPairs: EngineOpenIdentityKeyPairsInput,
): Promise<Extract<EngineClientCommandResult, { kind: "identityOpened" }>> {
  return {
    kind: "identityOpened",
    result: {
      encapsulationFingerprint: await toFingerprint(
        keyPairs.encapsulationPublicKey,
      ),
      signingFingerprint: await toFingerprint(keyPairs.signingPublicKey),
    },
  };
}

export function createWorkflowTransportHarness(options: {
  readonly busyCount?: number | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onCommand?: (
    command: EngineClientCommand,
  ) => Promise<EngineClientCommandResult> | EngineClientCommandResult;
  readonly onWorkflow?: (
    kind: EngineWasmRemoteWorkflowKind,
    operation: string,
    input: Readonly<Record<string, unknown>>,
  ) => WorkflowCompletionSpec;
}): WorkflowTransportHarness {
  const commands: EngineClientCommand[] = [];
  let pushHandlers: EngineTransportPushHandlers | null = null;
  let nextWorkflowId = 100;
  let remainingBusy = options.busyCount ?? 0;
  const stashedSecrets = new Map<
    number,
    {
      readonly claimToken: string;
      readonly data: Readonly<Record<string, unknown>>;
      readonly kind: EngineWasmRemoteWorkflowKind;
      readonly operation: string;
    }
  >();

  const emitSyncStatus = (status: EngineWasmSyncStatus) => {
    pushHandlers?.onSyncStatus?.(status);
  };

  const emitInvalidate = (slices: ReadonlyArray<string>) => {
    pushHandlers?.onInvalidateSlices?.(slices);
  };

  const handleRemoteWorkflow = (
    kind: EngineWasmRemoteWorkflowKind,
    input: Readonly<Record<string, unknown>>,
  ): EngineClientCommandResult => {
    if (remainingBusy > 0) {
      remainingBusy -= 1;
      queueMicrotask(() => {
        emitSyncStatus(makeBaseSyncStatus({ pendingHttpRequestId: null }));
      });
      throw new Error("[sync_http_busy] another HTTP workflow is in flight");
    }
    const operation = String(readRecordField(input, "operation") ?? "");
    const rawClaimToken = readRecordField(input, "claimToken");
    const claimToken = typeof rawClaimToken === "string" ? rawClaimToken : null;
    const workflowId = ++nextWorkflowId;
    const spec = options.onWorkflow?.(kind, operation, input) ?? {
      data: {},
      ok: true,
    };

    const sensitiveAvailable = Boolean(spec.sensitiveData && claimToken);
    if (sensitiveAvailable && spec.sensitiveData && claimToken) {
      stashedSecrets.set(workflowId, {
        claimToken,
        data: spec.sensitiveData,
        kind,
        operation,
      });
    }

    queueMicrotask(() => {
      emitSyncStatus(
        makeBaseSyncStatus({
          lastWorkflowResult: spec.ok
            ? {
                data: spec.data ?? {},
                kind,
                ok: true,
                operation,
                requestId: workflowId,
                ...(sensitiveAvailable
                  ? { sensitiveResultAvailable: true }
                  : {}),
              }
            : {
                error: spec.error ?? "workflow failed",
                errorCode: spec.errorCode ?? null,
                kind,
                ok: false,
                operation,
                requestId: workflowId,
                ...(spec.serverMayHaveCommitted !== undefined
                  ? { serverMayHaveCommitted: spec.serverMayHaveCommitted }
                  : {}),
                status: spec.status ?? null,
              },
          pendingHttpRequestId: null,
        }),
      );
    });

    return {
      kind: "syncStatus",
      status: makeBaseSyncStatus({ pendingHttpRequestId: workflowId }),
    };
  };

  const transport: EngineTransport = {
    async close() {
      options.onClose?.();
    },
    async execute(command) {
      commands.push(command);
      if (command.method === "openIdentity") {
        return createMockIdentityOpenedResult(command.keyPairs);
      }
      if (command.method === "closeIdentity") {
        return { kind: "identityClosed" };
      }
      if (command.method === "takeRemoteWorkflowResult") {
        const stashed = stashedSecrets.get(command.workflowId);
        if (!stashed || stashed.claimToken !== command.claimToken) {
          return {
            kind: "remoteWorkflowResult",
            result: { found: false, workflowId: command.workflowId },
          };
        }
        stashedSecrets.delete(command.workflowId);
        return {
          kind: "remoteWorkflowResult",
          result: {
            data: stashed.data,
            found: true,
            kind: stashed.kind,
            operation: stashed.operation,
            workflowId: command.workflowId,
          },
        };
      }
      if (command.method === "remoteBillingWorkflow") {
        return handleRemoteWorkflow("remoteOrgWorkflow", {
          ...(command.input as unknown as Readonly<Record<string, unknown>>),
          operation: "billing",
        });
      }
      if (command.method === "remoteRootBillingAdmin") {
        return handleRemoteWorkflow(
          "remoteRootAdmin",
          command.input as unknown as Readonly<Record<string, unknown>>,
        );
      }
      if (
        command.method === "remoteAuthWorkflow" ||
        command.method === "remoteOrgWorkflow" ||
        command.method === "remoteContainerMutation" ||
        command.method === "remoteRootAdmin"
      ) {
        return handleRemoteWorkflow(
          command.method,
          command.input as unknown as Readonly<Record<string, unknown>>,
        );
      }
      const answer = (await options.onCommand?.(command)) ?? { kind: "closed" };
      // The engine always answers this, so a test that does not has no device.
      return command.method === "getDeviceEnrollment" &&
        answer.kind === "closed"
        ? { enrollment: null, kind: "deviceEnrollment" }
        : answer;
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  return {
    client: createEngineClient(transport),
    commands,
    emitInvalidate,
    emitSyncStatus,
  };
}
