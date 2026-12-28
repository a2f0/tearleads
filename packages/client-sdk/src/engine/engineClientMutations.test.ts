import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import { dispatchAsyncRustEngineCommand } from "../sqlite/engine-worker/coLocatedRustAsyncDispatch";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/coLocatedRustEngineProtocol";
import { dirtySlicesForRustCommand } from "../sqlite/engine-worker/coLocatedRustPushHub";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import {
  createDirectEngineTransport,
  wrapDirectEngineHostAsAsync,
} from "./directEngineTransport";
import { createEngineClient } from "./engineClient";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";
import { createRemoteEngineTransport } from "./remoteEngineTransport";

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function buildMinimalAssets(): Record<string, string> {
  const seedJson = JSON.stringify({
    contacts: [],
    files: [],
    folders: [],
    groups: [],
    identitySeedPhrase:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    notes: [{ text: "SDK Seed Note\n\nBody" }],
    schemaVersion: 10,
  });
  const expectationsJson = JSON.stringify({ schemaVersion: 1 });
  const manifestJson = JSON.stringify({
    files: [
      {
        bytes: Buffer.byteLength(seedJson),
        path: "tearleads/seed.json",
        sha256: sha256Hex(seedJson),
      },
      {
        bytes: Buffer.byteLength(expectationsJson),
        path: "tearleads/expectations.json",
        sha256: sha256Hex(expectationsJson),
      },
    ],
  });
  return {
    "manifest.json": Buffer.from(manifestJson, "utf8").toString("base64"),
    "tearleads/expectations.json": Buffer.from(
      expectationsJson,
      "utf8",
    ).toString("base64"),
    "tearleads/seed.json": Buffer.from(seedJson, "utf8").toString("base64"),
  };
}

describe("EngineClient device-first mutations, seed, protocol validators, and direct/remote dispatch", () => {
  test("classifies seedVerifyLocal as read-only and all 15 mutations as mutating", () => {
    expect(ENGINE_READ_ONLY_METHODS.has("seedVerifyLocal")).toBe(true);
    for (const method of [
      "createChildContainer",
      "ensureSystemContainer",
      "renameContainer",
      "setContainerIcon",
      "moveContainer",
      "cancelContainerMove",
      "discardBlockedContainerCreate",
      "deleteContainer",
      "purgeContainer",
      "emptyTrash",
      "copyDocument",
      "relinkDocument",
      "restoreDocumentContent",
      "syncRefreshRootLane",
      "seedLocalContinuity",
      "seedLocalSyncRefusals",
    ] as const) {
      expect(ENGINE_READ_ONLY_METHODS.has(method)).toBe(false);
    }
  });

  test("validates worker protocol payloads and rejects malformed or forged requests", () => {
    const assets = buildMinimalAssets();
    const valid: unknown[] = [
      {
        id: 1,
        method: "createChildContainer",
        params: { name: "Sub", parentId: "root-1" },
      },
      {
        id: 2,
        method: "ensureSystemContainer",
        params: {
          name: "Contacts",
          organizationId: "org-1",
          parentId: "root-1",
          systemSlot: "contacts",
        },
      },
      {
        id: 3,
        method: "renameContainer",
        params: { containerId: "c-1", name: "New" },
      },
      {
        id: 4,
        method: "setContainerIcon",
        params: { containerId: "c-1", icon: null },
      },
      {
        containerId: "c-1",
        id: 5,
        method: "moveContainer",
        targetParentId: "c-2",
      },
      { containerId: "c-1", id: 6, method: "cancelContainerMove" },
      { containerId: "c-1", id: 7, method: "discardBlockedContainerCreate" },
      {
        containerId: "c-1",
        id: 8,
        method: "deleteContainer",
        requiredAncestorId: "root-1",
      },
      { containerId: "c-1", id: 9, method: "purgeContainer" },
      { id: 10, method: "emptyTrash", trashContainerId: "trash-1" },
      {
        id: 11,
        method: "relinkDocument",
        params: { localId: "d-1", targetContainerId: "c-2" },
      },
      {
        id: 12,
        method: "restoreDocumentContent",
        params: { localId: "d-1", stopIndex: 0 },
      },
      {
        id: 13,
        method: "syncRefreshRootLane",
        options: {
          clearPrincipalPolicyCaches: true,
          confirmRootChildListing: true,
        },
      },
      {
        id: 14,
        method: "seedLocalContinuity",
        params: {
          assets,
          organizationId: "org-1",
          rootId: "root-1",
          signingPrivateKeyBase64: "AAAA",
          writerUserId: "u-1",
        },
      },
      {
        id: 15,
        method: "seedLocalSyncRefusals",
        params: {
          organizationId: "org-1",
          rootId: "root-1",
          signingPrivateKeyBase64: "AAAA",
        },
      },
      {
        id: 16,
        method: "seedVerifyLocal",
        params: {
          assets,
          rootId: "root-1",
          signingPrivateKeyBase64: "AAAA",
          writerUserId: "u-1",
        },
      },
    ];
    for (const msg of valid) {
      expect(isCoLocatedRustEngineRequest(msg)).toBe(true);
    }

    const invalid: unknown[] = [
      // Reject forged runtimePeerSeed across worker boundary!
      {
        id: 101,
        method: "createChildContainer",
        params: {
          name: "Sub",
          parentId: "root-1",
          runtimePeerSeed: "forged",
        },
      },
      {
        id: 102,
        method: "renameContainer",
        params: { containerId: "c-1", name: "X", runtimePeerSeed: "forged" },
      },
      {
        id: 103,
        method: "restoreDocumentContent",
        params: { localId: "d-1", runtimePeerSeed: "forged", stopIndex: 0 },
      },
      // Both stopIndex and content -> rejected!
      {
        id: 104,
        method: "restoreDocumentContent",
        params: { content: { text: "a" }, localId: "d-1", stopIndex: 0 },
      },
      // Neither stopIndex nor content -> rejected!
      {
        id: 105,
        method: "restoreDocumentContent",
        params: { localId: "d-1" },
      },
      // Path traversal in seed assets -> rejected!
      {
        id: 106,
        method: "seedLocalContinuity",
        params: {
          assets: { "../etc/passwd": "AAAA" },
          organizationId: "org-1",
          rootId: "root-1",
          signingPrivateKeyBase64: "AAAA",
          writerUserId: "u-1",
        },
      },
      // Missing localId & documentId in relinkDocument -> rejected!
      {
        id: 107,
        method: "relinkDocument",
        params: { targetContainerId: "c-2" },
      },
    ];
    for (const msg of invalid) {
      expect(isCoLocatedRustEngineRequest(msg)).toBe(false);
    }
  });

  test("computes dirty slice hints for restoreDocumentContent and discardBlockedContainerCreate", () => {
    expect(
      dirtySlicesForRustCommand(
        { containerId: "c-1", method: "discardBlockedContainerCreate" },
        {
          kind: "blockedContainerCreateDiscarded",
          result: { containerId: "c-1", discarded: false },
        },
      ),
    ).toEqual([]);
    expect(
      dirtySlicesForRustCommand(
        { containerId: "c-1", method: "discardBlockedContainerCreate" },
        {
          kind: "blockedContainerCreateDiscarded",
          result: { containerId: "c-1", discarded: true },
        },
      ),
    ).toContain("explorer");

    const restoredSlices = dirtySlicesForRustCommand(
      {
        method: "restoreDocumentContent",
        params: { localId: "d-1", stopIndex: 0 },
      },
      {
        kind: "documentContentRestored",
        result: {
          calendarChanged: true,
          changed: true,
          contactChanged: true,
          documentId: "srv-1",
          localId: "d-1",
          queuedUpdateId: "u-1",
          versionVector: "AA==",
        },
      },
    );
    expect(restoredSlices).toContain("calendar");
    expect(restoredSlices).toContain("contacts");
  });

  test.skipIf(!isNativeLibraryAvailable())(
    "round-trips mutations and seeding through both DirectEngineTransport and RemoteEngineTransport",
    async () => {
      const assets = buildMinimalAssets();
      const signingKey = Buffer.alloc(64, 0x33).toString("base64");
      const orgId = "11111111-2222-4333-8444-555555555555";
      const rootId = "10000000-0000-4000-8000-000000000001";

      for (const mode of ["direct", "remote"] as const) {
        const host = openNativeMemoryEngine({
          allowLocalSeeding: true,
          blobEncryption: {
            key: new Uint8Array(32).fill(0x77),
            namespace: `sdk-${mode}-ns`,
          },
          runtimePeerSeed: `sdk-${mode}-peer`,
        });
        const defaultTransport =
          mode === "direct"
            ? createDirectEngineTransport(host)
            : createRemoteEngineTransport(
                { callRawProto: async (raw) => host.callRawProto(raw) },
                { runtimePeerSeed: `sdk-${mode}-peer` },
              );
        const defaultClient = createEngineClient(defaultTransport);
        try {
          await expect(
            defaultClient.dispatch({
              method: "seedLocalContinuity",
              params: {
                assets,
                organizationId: orgId,
                rootId,
                signingPrivateKeyBase64: signingKey,
                writerUserId: "user-sdk-1",
              },
            }),
          ).rejects.toThrow(/allowLocalSeeding/i);
        } finally {
          await defaultClient.close();
        }
        const transport =
          mode === "direct"
            ? createDirectEngineTransport(host, {
                allowLocalSeeding: true,
                closeHostOnClose: true,
              })
            : createRemoteEngineTransport(
                {
                  async callRawProto(raw) {
                    return host.callRawProto(raw);
                  },
                  close() {
                    host.close();
                  },
                },
                {
                  allowLocalSeeding: true,
                  runtimePeerSeed: `sdk-${mode}-peer`,
                },
              );
        const client = createEngineClient(transport);
        try {
          await client.dispatch({ method: "migrateSchema" });
          await client.dispatch({
            method: "upsertContainer",
            params: {
              displayName: "Root",
              effectiveAccessLevel: "admin",
              id: rootId,
              organizationId: orgId,
              serverCreatedAt: "2026-04-07T00:00:00.000Z",
            },
          });

          const created = await client.dispatch({
            method: "createChildContainer",
            params: {
              name: "Projects",
              organizationId: orgId,
              parentId: rootId,
            },
          });
          expect(created.kind).toBe("childContainerCreated");
          if (created.kind !== "childContainerCreated") throw new Error("kind");
          const cid = created.result.container.id;

          const renamed = await client.dispatch({
            method: "renameContainer",
            params: { containerId: cid, name: "Projects v2" },
          });
          expect(renamed.kind).toBe("containerMetadataUpdated");

          const seeded = await client.dispatch({
            method: "seedLocalContinuity",
            params: {
              assets,
              organizationId: orgId,
              rootId,
              signingPrivateKeyBase64: signingKey,
              writerUserId: "user-sdk-1",
            },
          });
          expect(seeded.kind).toBe("localContinuitySeeded");

          const verified = await client.dispatch({
            method: "seedVerifyLocal",
            params: {
              assets,
              rootId,
              signingPrivateKeyBase64: signingKey,
              writerUserId: "user-sdk-1",
            },
          });
          expect(verified.kind).toBe("localSeedVerified");
          if (verified.kind === "localSeedVerified") {
            expect(verified.result.verified).toBe(true);
          }
        } finally {
          await client.close();
        }
      }
    },
  );

  test.skipIf(!isNativeLibraryAvailable())(
    "routes adapted direct-host mutations, skips no-op ensureSystemContainer sync kick, and forwards syncRunner.applyStatus",
    async () => {
      const host = openNativeMemoryEngine({
        blobEncryption: {
          key: new Uint8Array(32).fill(0x41),
          namespace: "worker-dispatch-ns",
        },
        runtimePeerSeed: "worker-dispatch-peer",
      });
      const asyncHost = wrapDirectEngineHostAsAsync(host);
      try {
        host.migrateSchema();
        const orgId = "11111111-2222-4333-8444-555555555555";
        const rootId = "10000000-0000-4000-8000-000000000001";
        host.upsertContainer({
          displayName: "Root",
          effectiveAccessLevel: "admin",
          id: rootId,
          organizationId: orgId,
          serverCreatedAt: "2026-04-07T00:00:00.000Z",
        });
        host.syncInit({
          apiOrigin: "https://api.example",
          deviceId: "dev-worker-1",
          userId: "user-worker-1",
        });
        host.syncSetSession({
          issuedAtMs: Date.now(),
          token: "tok-worker-1",
          userId: "user-worker-1",
        });

        const appliedStatuses: number[] = [];
        const syncRunner = {
          applyStatus(status: {
            readonly rootListingConfirmedGeneration: number;
          }) {
            appliedStatuses.push(status.rootListingConfirmedGeneration);
          },
          isSyncActive: () => true,
        } as unknown as CoLocatedRustSyncEffectRunner;

        const run = (
          cmd: Parameters<typeof dispatchAsyncRustEngineCommand>[1],
        ) => dispatchAsyncRustEngineCommand(asyncHost, cmd, syncRunner);

        const created = await run({
          method: "createChildContainer",
          params: {
            name: "WorkerFolder",
            organizationId: orgId,
            parentId: rootId,
          },
        });
        expect(created?.kind).toBe("childContainerCreated");
        expect(appliedStatuses.length).toBeGreaterThanOrEqual(1);

        const ensureParams = {
          deferRemoteSync: true,
          name: "Contacts",
          organizationId: orgId,
          parentId: rootId,
          systemSlot: "contacts",
        };
        const firstEnsure = await run({
          method: "ensureSystemContainer",
          params: ensureParams,
        });
        expect(firstEnsure?.kind).toBe("systemContainerEnsured");
        const countBeforeNoop = appliedStatuses.length;
        const noopEnsure = await run({
          method: "ensureSystemContainer",
          params: ensureParams,
        });
        expect(noopEnsure?.kind).toBe("systemContainerEnsured");
        expect(appliedStatuses.length).toBe(countBeforeNoop);

        const refreshed = await run({
          method: "syncRefreshRootLane",
          options: { confirmRootChildListing: true },
        });
        expect(refreshed?.kind).toBe("syncStatus");
        expect(appliedStatuses.length).toBe(countBeforeNoop + 1);
      } finally {
        host.close();
      }
    },
  );
});
