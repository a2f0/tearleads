import { describe, expect, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import { assertLocalSeedingAllowed } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import { dirtySlicesForRustCommand } from "../sqlite/engine-worker/coLocatedRustPushHub";
import { createDirectEngineTransport } from "./directEngineTransport";
import type { DirectEngineHost } from "./engineClientTypes";
import { extractCommandSyncStatus } from "./engineTransportSyncHelpers";
import {
  createRemoteEngineTransport,
  type RemoteEngineChannel,
} from "./remoteEngineTransport";
import { createWorkerEngineTransport } from "./workerEngineTransport";

const SAMPLE_SYNC_STATUS: EngineWasmSyncStatus = {
  authenticated: true,
  credentialsInstalled: true,
  effects: [],
  lastWorkflowResult: null,
  lifecycle: "active",
  pendingAttachmentSyncs: [],
  pendingDocumentSyncs: [],
  pendingHttpRequestId: null,
  primaryAttention: null,
  realtimeState: "disconnected",
  rootListingConfirmed: false,
  rootListingConfirmedAt: null,
  rootListingConfirmedGeneration: 0,
  rootRefreshInProgress: false,
  treeReady: false,
};

const SAMPLE_REFUSALS_RESULT = {
  blockedContainerCreateIds: { foreignParent: "fp", pathTooDeep: "ptd" },
  detachedOrganizationId: "org-det",
  detachedPendingFolderMoveId: "dm",
  detachedRetainedFolderId: "dr",
  documentLocalIds: {
    activeOrphan: "d1",
    detachedOrphan: "d2",
    incomingQuarantined: "d3",
    moveAccessDenied: "d4",
    moveDestinationDeleted: "d5",
    movePartiallyApplied: "d6",
    rekeyExhausted: "d7",
    remotelyPurged: "d8",
    requestTooLarge: "d9",
    twoFactorRequired: "d10",
    writeAccessDenied: "d11",
  },
  fixtureCount: 16,
  noticeId: "n-1",
};

function createStubDirectHost(calledMethods: string[]): DirectEngineHost {
  return new Proxy({} as DirectEngineHost, {
    get(_target, prop) {
      if (prop === "listSliceRevisions") {
        return () => [];
      }
      if (prop === "seedLocalSyncRefusals") {
        return () => {
          calledMethods.push("seedLocalSyncRefusals");
          return SAMPLE_REFUSALS_RESULT;
        };
      }
      if (prop === "seedLocalContinuity") {
        return () => {
          calledMethods.push("seedLocalContinuity");
          return {
            assetCount: 0,
            containerCount: 1,
            documentCount: 1,
            organizationId: "org-1",
            rootContainerId: "root-1",
            userId: "user-1",
          };
        };
      }
      return () => {
        calledMethods.push(String(prop));
        return {};
      };
    },
  });
}

function createStubRemoteChannel(calledMethods: string[]): RemoteEngineChannel {
  return {
    async callRawJson(requestJson: string): Promise<string> {
      const parsed = JSON.parse(requestJson) as { method: string };
      calledMethods.push(parsed.method);
      if (parsed.method === "listSliceRevisions") {
        return JSON.stringify({ ok: true, result: { revisions: [] } });
      }
      if (parsed.method === "seedLocalSyncRefusals") {
        return JSON.stringify({ ok: true, result: SAMPLE_REFUSALS_RESULT });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
  };
}

const SAMPLE_REFUSALS_PARAMS = {
  organizationId: "org-1",
  rootId: "root-1",
  signingPrivateKeyBase64: "AAAA",
} as const;

async function assertTransportSeedingGate(
  createTransport: (allowLocalSeeding: boolean) => {
    execute: (command: {
      readonly method: "seedLocalSyncRefusals";
      readonly params: typeof SAMPLE_REFUSALS_PARAMS;
    }) => Promise<{ readonly kind: string }>;
  },
  called: string[],
  syncThrow = false,
): Promise<void> {
  const blocked = createTransport(false);
  const callBlocked = () =>
    blocked.execute({
      method: "seedLocalSyncRefusals",
      params: SAMPLE_REFUSALS_PARAMS,
    });
  if (syncThrow) {
    expect(callBlocked).toThrow(/disabled on this engine transport/);
  } else {
    await expect(callBlocked()).rejects.toThrow(
      /disabled on this engine transport/,
    );
  }
  expect(called).toEqual([]);

  const optedIn = createTransport(true);
  const res = await optedIn.execute({
    method: "seedLocalSyncRefusals",
    params: SAMPLE_REFUSALS_PARAMS,
  });
  expect(res.kind).toBe("localSyncRefusalsSeeded");
  expect(called).toContain("seedLocalSyncRefusals");
}

describe("non-native transport seeding gate, sync-status extraction, and restore dirty slices", () => {
  test("assertLocalSeedingAllowed blocks seeding by default and allows opt-in", () => {
    expect(() =>
      assertLocalSeedingAllowed("seedLocalContinuity", undefined),
    ).toThrow(/disabled on this engine transport/);
    expect(() =>
      assertLocalSeedingAllowed("seedLocalSyncRefusals", false),
    ).toThrow(/disabled on this engine transport/);
    expect(() =>
      assertLocalSeedingAllowed("seedLocalContinuity", true),
    ).not.toThrow();
    expect(() =>
      assertLocalSeedingAllowed("seedVerifyLocal", false),
    ).not.toThrow();
  });

  test("DirectEngineTransport blocks seeding before touching host unless opted in", async () => {
    const called: string[] = [];
    const defaultTransport = createDirectEngineTransport(
      createStubDirectHost(called),
    );
    await expect(
      defaultTransport.execute({
        method: "seedLocalContinuity",
        params: {
          assets: {},
          organizationId: "org-1",
          rootId: "root-1",
          signingPrivateKeyBase64: "AAAA",
          writerUserId: "user-1",
        },
      }),
    ).rejects.toThrow(/disabled on this engine transport/);
    await assertTransportSeedingGate(
      (allowLocalSeeding) =>
        createDirectEngineTransport(
          createStubDirectHost(called),
          allowLocalSeeding ? { allowLocalSeeding: true } : undefined,
        ),
      called,
    );
  });

  test("RemoteEngineTransport blocks seeding before touching channel unless opted in", async () => {
    const called: string[] = [];
    await assertTransportSeedingGate(
      (allowLocalSeeding) =>
        createRemoteEngineTransport(createStubRemoteChannel(called), {
          ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
          runtimePeerSeed: "seed-1",
        }),
      called,
    );
  });

  test("WorkerEngineTransport blocks seeding before touching coordinator unless opted in", async () => {
    const called: string[] = [];
    const stubCoordinator = {
      close: async () => undefined,
      deleteDatabase: async () => undefined,
      execute: async (command: { readonly method: string }) => {
        called.push(command.method);
        return {
          kind: "localSyncRefusalsSeeded" as const,
          result: SAMPLE_REFUSALS_RESULT,
        };
      },
      subscribePushEvents: () => () => undefined,
    } as unknown as Parameters<typeof createWorkerEngineTransport>[0];

    await assertTransportSeedingGate(
      (allowLocalSeeding) =>
        createWorkerEngineTransport(
          stubCoordinator,
          allowLocalSeeding ? { allowLocalSeeding: true } : undefined,
        ),
      called,
      true,
    );
  });

  test("extractCommandSyncStatus returns status for syncStatus and remote delete/purge only", () => {
    expect(
      extractCommandSyncStatus({
        kind: "syncStatus",
        status: SAMPLE_SYNC_STATUS,
      }),
    ).toBe(SAMPLE_SYNC_STATUS);
    expect(
      extractCommandSyncStatus({
        kind: "containerDeleted",
        result: {
          mode: "remote",
          syncStatus: SAMPLE_SYNC_STATUS,
        },
      }),
    ).toBe(SAMPLE_SYNC_STATUS);
    expect(
      extractCommandSyncStatus({
        kind: "containerPurged",
        result: {
          mode: "remote",
          syncStatus: SAMPLE_SYNC_STATUS,
        },
      }),
    ).toBe(SAMPLE_SYNC_STATUS);
    expect(
      extractCommandSyncStatus({
        kind: "containerDeleted",
        result: {
          containerId: "c-1",
          deleted: true,
          deletedAt: null,
          mode: "local",
        },
      }),
    ).toBeNull();
    expect(
      extractCommandSyncStatus({
        kind: "containerPurged",
        result: {
          deletedContainerIds: ["c-1"],
          mode: "local",
          purgedDocumentCount: 0,
          rootContainerId: "c-1",
          unlinkedDocumentCount: 0,
        },
      }),
    ).toBeNull();
  });

  test("restoreDocumentContent emits no dirty slices when changed is false", () => {
    const cmd = {
      method: "restoreDocumentContent" as const,
      params: { content: { text: "same" }, localId: "doc-1" },
    };
    expect(
      dirtySlicesForRustCommand(cmd, {
        kind: "documentContentRestored",
        result: {
          calendarChanged: false,
          changed: false,
          contactChanged: false,
          documentId: null,
          localId: "doc-1",
          queuedUpdateId: null,
          versionVector: "{}",
        },
      }),
    ).toEqual([]);
    expect(
      dirtySlicesForRustCommand(cmd, {
        kind: "documentContentRestored",
        result: {
          calendarChanged: false,
          changed: true,
          contactChanged: false,
          documentId: null,
          localId: "doc-1",
          queuedUpdateId: "u-1",
          versionVector: "{}",
        },
      }),
    ).toContain("document-session");
  });
});
