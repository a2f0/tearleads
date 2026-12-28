import { describe, expect, test } from "bun:test";
import type {
  AsyncEngineHost,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { dispatchAsyncRustEngineCommand } from "../sqlite/engine-worker/coLocatedRustAsyncDispatch";
import { dispatchEngineRequest } from "../sqlite/engine-worker/coLocatedRustEngine.testUtils";
import { assertLocalSeedingAllowed } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import { dirtySlicesForRustCommand } from "../sqlite/engine-worker/coLocatedRustPushHub";
import { dispatchRustSyncCommand } from "../sqlite/engine-worker/coLocatedRustSyncDispatch";
import { registerCoLocatedRustEngineWorker } from "../sqlite/engine-worker/engineWorkerEntrypoint";
import { createDirectEngineTransport } from "./directEngineTransport";
import type { DirectEngineHost } from "./engineClientTypes";
import {
  decodeRpcMethod,
  pbBytes,
  pbStr,
  pbVarintField,
  rpcOk,
} from "./engineProtoWire.testUtils";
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
    async callRawProto(requestBytes: Uint8Array): Promise<Uint8Array> {
      const fullMethod = decodeRpcMethod(requestBytes);
      const rpcName = fullMethod.split("/").at(-1) ?? fullMethod;
      calledMethods.push(rpcName);
      if (rpcName === "SeedLocalSyncRefusals") {
        const b = SAMPLE_REFUSALS_RESULT.blockedContainerCreateIds;
        const d = SAMPLE_REFUSALS_RESULT.documentLocalIds;
        const blocked = [
          ...pbStr(1, b.foreignParent),
          ...pbStr(2, b.pathTooDeep),
        ];
        const docFields = [
          d.activeOrphan,
          d.detachedOrphan,
          d.incomingQuarantined,
          d.moveAccessDenied,
          d.moveDestinationDeleted,
          d.movePartiallyApplied,
          d.rekeyExhausted,
          d.remotelyPurged,
          d.requestTooLarge,
          d.twoFactorRequired,
          d.writeAccessDenied,
        ];
        const docs = docFields.flatMap((v, idx) => pbStr(idx + 1, v));
        return rpcOk([
          ...pbBytes(1, blocked),
          ...pbStr(2, SAMPLE_REFUSALS_RESULT.detachedOrganizationId),
          ...pbStr(3, SAMPLE_REFUSALS_RESULT.detachedPendingFolderMoveId),
          ...pbStr(4, SAMPLE_REFUSALS_RESULT.detachedRetainedFolderId),
          ...pbBytes(5, docs),
          ...pbVarintField(6, SAMPLE_REFUSALS_RESULT.fixtureCount),
          ...(SAMPLE_REFUSALS_RESULT.noticeId !== null
            ? pbStr(7, SAMPLE_REFUSALS_RESULT.noticeId)
            : []),
        ]);
      }
      return rpcOk([]);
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
): Promise<void> {
  const blocked = createTransport(false);
  await expect(
    blocked.execute({
      method: "seedLocalSyncRefusals",
      params: SAMPLE_REFUSALS_PARAMS,
    }),
  ).rejects.toThrow(/disabled on this engine transport/);
  expect(called).toEqual([]);

  const optedIn = createTransport(true);
  const res = await optedIn.execute({
    method: "seedLocalSyncRefusals",
    params: SAMPLE_REFUSALS_PARAMS,
  });
  expect(res.kind).toBe("localSyncRefusalsSeeded");
  expect(
    called.includes("seedLocalSyncRefusals") ||
      called.includes("SeedLocalSyncRefusals"),
  ).toBe(true);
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

  test("syncStart without session initializes sync without installing a session or crawling", async () => {
    const syncCalls: string[] = [];
    const syncEngine = {
      syncInit: () => {
        syncCalls.push("syncInit");
        return SAMPLE_SYNC_STATUS;
      },
      syncRequestCrawl: () => {
        syncCalls.push("syncRequestCrawl");
        return SAMPLE_SYNC_STATUS;
      },
      syncSetSession: () => {
        syncCalls.push("syncSetSession");
        return SAMPLE_SYNC_STATUS;
      },
      syncStep: () => {
        syncCalls.push("syncStep");
        return SAMPLE_SYNC_STATUS;
      },
    } as unknown as EngineWasmSyncMethods;

    const syncRes = dispatchRustSyncCommand(syncEngine, {
      config: {
        apiOrigin: "https://api.example.test",
        deviceId: "dev-1",
        userId: "seed-1",
      },
      method: "syncStart",
    });
    expect(syncRes.kind).toBe("syncStatus");
    expect(syncCalls).toEqual(["syncInit", "syncStep"]);

    const remoteCalls: string[] = [];
    const asyncEngine = {
      syncInit: async () => {
        remoteCalls.push("syncInit");
        return SAMPLE_SYNC_STATUS;
      },
      syncRequestCrawl: async () => {
        remoteCalls.push("syncRequestCrawl");
        return SAMPLE_SYNC_STATUS;
      },
      syncSetSession: async () => {
        remoteCalls.push("syncSetSession");
        return SAMPLE_SYNC_STATUS;
      },
      syncStep: async () => {
        remoteCalls.push("syncStep");
        return SAMPLE_SYNC_STATUS;
      },
    } as unknown as AsyncEngineHost;

    const remoteRes = await dispatchAsyncRustEngineCommand(asyncEngine, {
      config: {
        apiOrigin: "https://api.example.test",
        deviceId: "dev-1",
        userId: "seed-1",
      },
      method: "syncStart",
    });
    expect(remoteRes.kind).toBe("syncStatus");
    expect(remoteCalls).toEqual(["syncInit", "syncStep"]);
  });

  test("registerCoLocatedRustEngineWorker reads self.name and self.location allowLocalSeeding opt-in", async () => {
    const originalLocation = Object.getOwnPropertyDescriptor(
      globalThis,
      "location",
    );
    const originalName = Object.getOwnPropertyDescriptor(globalThis, "name");
    const restore = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    };
    const scope = {
      addEventListener() {},
      postMessage() {},
      removeEventListener() {},
    };
    const baseUrl = "https://app.example.test/engine-worker.js";
    // Service Worker cache responses strip URL fragments from self.location.href,
    // so WorkerOptions.name (`self.name`) is the primary startup opt-in channel.
    const cases: ReadonlyArray<readonly [string, string | undefined, RegExp]> =
      [
        [baseUrl, undefined, /disabled on this engine transport/],
        [baseUrl, "allowLocalSeeding=0", /disabled on this engine transport/],
        [baseUrl, "allowLocalSeeding=1", /worker is not open/],
        [baseUrl, "foo=bar&allowLocalSeeding=1", /worker is not open/],
        [
          `${baseUrl}#foo=bar&allowLocalSeeding=1`,
          undefined,
          /worker is not open/,
        ],
        [`${baseUrl}?allowLocalSeeding=1`, undefined, /worker is not open/],
      ];
    try {
      for (const [href, name, expectedError] of cases) {
        Object.defineProperty(globalThis, "location", {
          configurable: true,
          value: { href },
          writable: true,
        });
        if (name !== undefined) {
          Object.defineProperty(globalThis, "name", {
            configurable: true,
            value: name,
            writable: true,
          });
        } else {
          Reflect.deleteProperty(globalThis, "name");
        }
        const host = registerCoLocatedRustEngineWorker(scope);
        try {
          const response = await dispatchEngineRequest(host, {
            id: 1,
            method: "seedLocalSyncRefusals",
            params: SAMPLE_REFUSALS_PARAMS,
          });
          expect(response.ok).toBe(false);
          if (!response.ok) expect(response.error).toMatch(expectedError);
        } finally {
          host.dispose();
        }
      }
    } finally {
      restore("location", originalLocation);
      restore("name", originalName);
    }
  });
});
