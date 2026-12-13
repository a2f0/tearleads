import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createDirectEngineTransport,
  createEngineClient,
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type EngineWasmSyncStatus,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmRemoteWorkflowKind,
  type EngineWasmSqliteDatabase,
} from "@tearleads/core/engine-wasm";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
} from "@tearleads/crypto";
import type { CreateEngineClientOptions } from "../../src/host/AppHostConfig";
import { readRecordField } from "../../src/providers/engine/engineRemoteWorkflow";
import { createHostConfigForTest } from "./testHostConfig";

// Resolved through `@tearleads/core`'s declared package export; `packages/app`
// depends on `@tearleads/core` so `app#test` (`$TURBO_EXTENDS$` -> `^build`)
// runs `@tearleads/core#build` and hashes its `pkg/**` WASM output.
const ENGINE_WASM_PATH = fileURLToPath(
  import.meta.resolve("@tearleads/core/pkg/engine/tearleads_engine_wasm.wasm"),
);

let cachedWasmBytes: Uint8Array | null = null;

async function loadEngineWasmBytes(): Promise<Uint8Array> {
  if (!cachedWasmBytes) {
    cachedWasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
  }
  return cachedWasmBytes;
}

type SqliteBinding = string | number | bigint | Uint8Array | null;

function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  const counts = { last: 0, total: 0 };
  return {
    changes: (total) => (total ? counts.total : counts.last),
    exec(sql, options) {
      const statement = db.query(sql);
      const bindings = (options?.bind ?? []) as ReadonlyArray<SqliteBinding>;
      if (statement.columnNames.length === 0) {
        counts.last = Number(statement.run(...bindings).changes);
        counts.total += counts.last;
        return;
      }
      counts.last = 0;
      options?.columnNames?.push(...statement.columnNames);
      const outputRows = options?.resultRows;
      if (!outputRows) return;
      for (const tuple of statement.values(...bindings)) {
        outputRows.push(tuple as unknown[]);
      }
    },
  };
}

function createMemoryEngineBlobStore(): EngineWasmBlobStore {
  const blobs = new Map<string, Uint8Array>();
  return {
    deleteBlob: (key) => {
      blobs.delete(key);
    },
    readBlob: (key) => blobs.get(key) ?? null,
    writeBlob: (key, bytes) => {
      blobs.set(key, bytes.slice());
    },
  };
}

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
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "wss://api.example.test/events",
  });
}

export async function openWasmEngineClientForTest(options?: {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly migrate?: boolean | undefined;
  readonly runtimePeerSeed?: string | undefined;
}): Promise<EngineClient> {
  const wasmModule = await loadEngineWasmBytes();
  const db = new Database(":memory:");
  const allowLocalSeeding = options?.allowLocalSeeding === true;
  const host = createEngineWasmHost({
    ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    blobEncryption: {
      key: new Uint8Array(32).fill(0x5a),
      namespace: "wave7b-wasm-test",
    },
    blobs: createMemoryEngineBlobStore(),
    database: createBunSqliteAdapter(db),
    runtimePeerSeed: options?.runtimePeerSeed ?? "wave7b-test-peer",
    wasmModule,
  });
  if (options?.migrate !== false) {
    host.migrateSchema();
  }
  const transport = createDirectEngineTransport(host, {
    ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    closeHostOnClose: true,
  });
  return createEngineClient({
    ...transport,
    async close() {
      await transport.close?.();
      db.close();
    },
  });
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

export function makeDeviceEnrollmentFixture(overrides: {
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
  const tearleads = new Tearleads({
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

export function createWorkflowTransportHarness(options: {
  readonly busyCount?: number | undefined;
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
    async close() {},
    async execute(command) {
      commands.push(command);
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
      if (command.method === "remoteAuthWorkflow") {
        return handleRemoteWorkflow(
          "remoteAuthWorkflow",
          command.input as unknown as Readonly<Record<string, unknown>>,
        );
      }
      if (command.method === "remoteOrgWorkflow") {
        return handleRemoteWorkflow(
          "remoteOrgWorkflow",
          command.input as unknown as Readonly<Record<string, unknown>>,
        );
      }
      if (command.method === "remoteRootAdmin") {
        return handleRemoteWorkflow(
          "remoteRootAdmin",
          command.input as unknown as Readonly<Record<string, unknown>>,
        );
      }
      if (options.onCommand) {
        return options.onCommand(command);
      }
      return { kind: "closed" };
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
