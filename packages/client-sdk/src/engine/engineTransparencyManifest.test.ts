import { describe, expect, test } from "bun:test";
import type {
  EngineWasmSyncConfig,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { dispatchAsyncSyncCommand } from "../sqlite/engine-worker/coLocatedRustAsyncSyncDispatch";
import type { CoLocatedRustEngineCoordinator } from "../sqlite/engine-worker/coLocatedRustCoordinatorTypes";
import { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { createDirectEngineTransport } from "./directEngineTransport";
import type {
  DirectEngineHost,
  EngineClientCommand,
} from "./engineClientTypes";
import {
  applyHostTransparencyTrustManifest,
  normalizeHostTransparencyTrustManifest,
} from "./engineTransportSyncHelpers";
import {
  createRemoteEngineTransport,
  type RemoteEngineChannel,
} from "./remoteEngineTransport";
import { createWorkerEngineTransport } from "./workerEngineTransport";

const MANIFEST_V1 = '{"version":1,"tier":"staging"}';
const MANIFEST_V2 = '{"version":1,"tier":"production"}';

const ACTIVE_STATUS: EngineWasmSyncStatus = {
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

const BASE_SYNC_START: Extract<
  EngineClientCommand,
  { readonly method: "syncStart" }
> = {
  config: {
    apiOrigin: "https://api.example.test",
    appKind: "documents",
    deviceId: "dev-1",
    userId: "user-1",
  },
  initialCrawl: false,
  method: "syncStart",
};

function createStubDirectSyncHost(
  seenConfigs: Array<EngineWasmSyncConfig>,
): DirectEngineHost {
  return new Proxy({} as DirectEngineHost, {
    get(_target, prop) {
      if (prop === "listSliceRevisions") return () => [];
      if (prop === "syncInit") {
        return (config: EngineWasmSyncConfig) => {
          seenConfigs.push(config);
          return ACTIVE_STATUS;
        };
      }
      if (
        prop === "syncStep" ||
        prop === "syncStatus" ||
        prop === "syncSetOnline" ||
        prop === "syncSetSession"
      ) {
        return () => ACTIVE_STATUS;
      }
      return () => ({});
    },
  });
}

describe("host transparencyTrustManifestJson transport pinning", () => {
  test("normalizes valid manifests and fails closed on empty/whitespace or conflicting overrides", () => {
    expect(normalizeHostTransparencyTrustManifest(undefined)).toBeUndefined();
    expect(normalizeHostTransparencyTrustManifest(`  ${MANIFEST_V1}\n`)).toBe(
      MANIFEST_V1,
    );
    expect(() => normalizeHostTransparencyTrustManifest("")).toThrow(
      /non-empty JSON string/,
    );
    expect(() => normalizeHostTransparencyTrustManifest("   \t ")).toThrow(
      /non-empty JSON string/,
    );

    const enriched = applyHostTransparencyTrustManifest(
      BASE_SYNC_START,
      MANIFEST_V1,
    );
    expect(enriched.method).toBe("syncStart");
    if (enriched.method === "syncStart") {
      expect(enriched.config.transparencyTrustManifestJson).toBe(MANIFEST_V1);
    }

    // Matching explicit manifest is allowed; conflicting or empty override fails closed.
    const sameOverride: EngineClientCommand = {
      ...BASE_SYNC_START,
      config: {
        ...BASE_SYNC_START.config,
        transparencyTrustManifestJson: ` ${MANIFEST_V1} `,
      },
    };
    const pinnedSame = applyHostTransparencyTrustManifest(
      sameOverride,
      MANIFEST_V1,
    );
    if (pinnedSame.method === "syncStart") {
      expect(pinnedSame.config.transparencyTrustManifestJson).toBe(MANIFEST_V1);
    }
    expect(() =>
      applyHostTransparencyTrustManifest(
        {
          ...BASE_SYNC_START,
          config: {
            ...BASE_SYNC_START.config,
            transparencyTrustManifestJson: MANIFEST_V2,
          },
        },
        MANIFEST_V1,
      ),
    ).toThrow(/cannot override host-pinned trust manifest/);
    expect(() =>
      applyHostTransparencyTrustManifest(
        {
          ...BASE_SYNC_START,
          config: {
            ...BASE_SYNC_START.config,
            transparencyTrustManifestJson: "",
          },
        },
        MANIFEST_V1,
      ),
    ).toThrow(/cannot override host-pinned trust manifest/);
  });

  test("DirectEngineTransport pins host manifest onto syncStart and rejects invalid options", async () => {
    const seen: Array<EngineWasmSyncConfig> = [];
    expect(() =>
      createDirectEngineTransport(createStubDirectSyncHost(seen), {
        transparencyTrustManifestJson: "   ",
      }),
    ).toThrow(/non-empty JSON string/);

    const transport = createDirectEngineTransport(
      createStubDirectSyncHost(seen),
      { transparencyTrustManifestJson: MANIFEST_V1 },
    );
    await transport.execute(BASE_SYNC_START);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.transparencyTrustManifestJson).toBe(MANIFEST_V1);

    await expect(
      transport.execute({
        ...BASE_SYNC_START,
        config: {
          ...BASE_SYNC_START.config,
          transparencyTrustManifestJson: MANIFEST_V2,
        },
      }),
    ).rejects.toThrow(/cannot override host-pinned trust manifest/);
    await transport.close?.();
  });

  test("WorkerEngineTransport pins host manifest onto syncStart and rejects blank manifests", async () => {
    const executed: EngineClientCommand[] = [];
    const stubCoordinator = {
      close: async () => undefined,
      deleteDatabase: async () => undefined,
      execute: async (command: EngineClientCommand) => {
        executed.push(command);
        return { kind: "syncStatus" as const, status: ACTIVE_STATUS };
      },
      subscribePushEvents: () => () => undefined,
    } as unknown as CoLocatedRustEngineCoordinator;

    expect(() =>
      createWorkerEngineTransport(stubCoordinator, {
        transparencyTrustManifestJson: "",
      }),
    ).toThrow(/non-empty JSON string/);

    const transport = createWorkerEngineTransport(stubCoordinator, {
      transparencyTrustManifestJson: MANIFEST_V1,
    });
    await transport.execute(BASE_SYNC_START);
    expect(executed).toHaveLength(1);
    const sent = executed[0];
    expect(sent?.method).toBe("syncStart");
    if (sent?.method === "syncStart") {
      expect(sent.config.transparencyTrustManifestJson).toBe(MANIFEST_V1);
    }

    await expect(
      transport.execute({
        ...BASE_SYNC_START,
        config: {
          ...BASE_SYNC_START.config,
          transparencyTrustManifestJson: MANIFEST_V2,
        },
      }),
    ).rejects.toThrow(/cannot override host-pinned trust manifest/);
  });

  test("RemoteEngineTransport rejects blank manifests and conflicting syncStart overrides before RPC", async () => {
    let rpcCalls = 0;
    const channel: RemoteEngineChannel = {
      async callRawProto() {
        rpcCalls += 1;
        return new Uint8Array();
      },
    };
    expect(() =>
      createRemoteEngineTransport(channel, {
        transparencyTrustManifestJson: "\n\t",
      }),
    ).toThrow(/non-empty JSON string/);

    const transport = createRemoteEngineTransport(channel, {
      transparencyTrustManifestJson: MANIFEST_V1,
    });
    await expect(
      transport.execute({
        ...BASE_SYNC_START,
        config: {
          ...BASE_SYNC_START.config,
          transparencyTrustManifestJson: MANIFEST_V2,
        },
      }),
    ).rejects.toThrow(/cannot override host-pinned trust manifest/);
    expect(rpcCalls).toBe(0);
    await transport.close?.();
  });

  test("dispatchAsyncSyncCommand re-initializes SyncInit when transparencyTrustManifestJson changes", async () => {
    const initManifests: Array<string | undefined> = [];
    const host = {
      syncInit(config: { readonly transparencyTrustManifestJson?: string }) {
        initManifests.push(config.transparencyTrustManifestJson);
        return ACTIVE_STATUS;
      },
      syncRequestCrawl: () => ACTIVE_STATUS,
      syncSetOnline: () => ACTIVE_STATUS,
      syncSetSession: () => ACTIVE_STATUS,
      syncStatus: () => ACTIVE_STATUS,
      syncStep: () => ACTIVE_STATUS,
    };
    const runner = new CoLocatedRustSyncEffectRunner(
      { runSerializedSyncCallback: async () => undefined },
      {},
    );

    await dispatchAsyncSyncCommand(host as never, BASE_SYNC_START, runner);
    expect(initManifests).toEqual([undefined]);

    // Same config without manifest reuses active sync without re-calling syncInit.
    await dispatchAsyncSyncCommand(host as never, BASE_SYNC_START, runner);
    expect(initManifests).toEqual([undefined]);

    // Adding a manifest MUST re-run syncInit rather than reusing the unpinned session.
    await dispatchAsyncSyncCommand(
      host as never,
      {
        ...BASE_SYNC_START,
        config: {
          ...BASE_SYNC_START.config,
          transparencyTrustManifestJson: MANIFEST_V1,
        },
      },
      runner,
    );
    expect(initManifests).toEqual([undefined, MANIFEST_V1]);

    // Changing manifest MUST re-run syncInit again.
    await dispatchAsyncSyncCommand(
      host as never,
      {
        ...BASE_SYNC_START,
        config: {
          ...BASE_SYNC_START.config,
          transparencyTrustManifestJson: MANIFEST_V2,
        },
      },
      runner,
    );
    expect(initManifests).toEqual([undefined, MANIFEST_V1, MANIFEST_V2]);
  });
});
