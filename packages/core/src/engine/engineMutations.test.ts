import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { encodeBase64 } from "../engine-wasm/engineWasmCodec";
import {
  isEngineSliceId,
  isNativeLibraryAvailable,
  type NativeEngineHost,
  type NativeEngineOpenOptions,
  openNativeMemoryEngine,
} from "../native";
import {
  diffEngineSliceRevisions,
  dirtyEngineSlicesForMethod,
  indexEngineSliceRevisions,
} from "./engineSliceHelpers";

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function buildMinimalContinuityAssets(): Record<string, string> {
  const seedJson = JSON.stringify({
    contacts: [
      {
        fields: { firstName: "Rosa", lastName: "Diaz" },
        id: "rosa",
        rows: [
          { label: "Work", recordType: "email", value: "rosa@example.test" },
        ],
      },
    ],
    files: [
      {
        attachments: [
          {
            file: "sample.pdf",
            mimeType: "application/pdf",
            slot: "title",
          },
        ],
        fields: { make: "Honda", model: "CR-V", year: "2024" },
        kind: "vehicle",
      },
    ],
    folders: [
      {
        files: [],
        name: "Household",
        notes: [{ text: "Groceries\n- Oats" }],
      },
    ],
    groups: [],
    identitySeedPhrase:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    notes: [{ text: "Emergency Plan\n\nKeep flashlight charged." }],
    schemaVersion: 10,
  });
  const expectationsJson = JSON.stringify({ schemaVersion: 1 });
  const sampleBytes = new TextEncoder().encode("%PDF-1.7-SAMPLE-TITLE");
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
      {
        bytes: sampleBytes.byteLength,
        path: "tearleads/sample.pdf",
        sha256: sha256Hex(sampleBytes),
      },
    ],
  });
  const enc = new TextEncoder();
  return {
    "manifest.json": encodeBase64(enc.encode(manifestJson)),
    "tearleads/expectations.json": encodeBase64(enc.encode(expectationsJson)),
    "tearleads/sample.pdf": encodeBase64(sampleBytes),
    "tearleads/seed.json": encodeBase64(enc.encode(seedJson)),
  };
}

const orgId = "11111111-2222-4333-8444-555555555555";
const rootId = "10000000-0000-4000-8000-000000000001";

/** Runs `run` with an engine that holds the root folder of an organization. */
function withRootedEngine(
  options: NativeEngineOpenOptions,
  run: (engine: NativeEngineHost) => void,
): void {
  const engine = openNativeMemoryEngine(options);
  try {
    engine.migrateSchema();
    engine.upsertContainer({
      displayName: "Root",
      effectiveAccessLevel: "admin",
      id: rootId,
      organizationId: orgId,
      serverCreatedAt: "2026-04-07T00:00:00.000Z",
    });
    run(engine);
  } finally {
    engine.close();
  }
}

describe("@tearleads/core device-first mutations and local seed", () => {
  test.if(isNativeLibraryAvailable())(
    "executes container create/ensure/rename/icon/move/cancel/delete/emptyTrash and slice parity",
    () => {
      withRootedEngine(
        {
          blobEncryption: {
            key: new Uint8Array(32).fill(0x5a),
            namespace: "ts-mutations-ns",
          },
          runtimePeerSeed: "ts-mut-peer-1",
        },
        (engine) => {
          const beforeCreate = indexEngineSliceRevisions(
            engine.listSliceRevisions(),
          );
          const created = engine.createChildContainer({
            icon: "lucide:folder",
            name: "Alpha",
            organizationId: orgId,
            parentId: rootId,
          });
          expect(created.container.name).toBe("Alpha");
          expect(created.intentEnqueued).toBe(true);
          const afterCreate = diffEngineSliceRevisions(
            beforeCreate,
            engine.listSliceRevisions(),
          );
          expect([...afterCreate].sort()).toEqual(
            [
              ...dirtyEngineSlicesForMethod("createChildContainer").filter(
                isEngineSliceId,
              ),
            ].sort(),
          );

          const ensured = engine.ensureSystemContainer({
            deferRemoteSync: true,
            icon: "lucide:users",
            name: "Contacts",
            organizationId: orgId,
            parentId: rootId,
            systemSlot: "contacts",
          });
          expect(ensured.created).toBe(true);
          expect(ensured.intentEnqueued).toBe(false);

          const promoted = engine.ensureSystemContainer({
            awaitParentListing: true,
            name: "Contacts",
            organizationId: orgId,
            parentId: rootId,
            promoteLocalOnly: true,
            systemSlot: "contacts",
          });
          expect(promoted.container.id).toBe(ensured.container.id);
          expect(promoted.promoted).toBe(true);
          expect(promoted.intentEnqueued).toBe(true);

          const earlier = engine.ensureSystemContainer({
            deferRemoteSync: true,
            name: "Plans",
            organizationId: orgId,
            parentId: rootId,
            systemSlot: "plans-earlier",
          });
          const taken = engine.ensureSystemContainer({
            localCopyId: earlier.container.id,
            name: "Plans",
            organizationId: orgId,
            parentId: rootId,
            promoteLocalOnly: true,
            systemSlot: "plans",
          });
          expect(taken.container).toMatchObject({
            id: earlier.container.id,
            systemSlot: "plans",
          });
          expect(taken.documentsMoved).toBe(false);

          const renamed = engine.renameContainer({
            containerId: created.container.id,
            name: "Alpha Renamed",
          });
          expect(renamed.container.name).toBe("Alpha Renamed");

          const iconed = engine.setContainerIcon({
            containerId: created.container.id,
            icon: "lucide:star",
          });
          expect(iconed.container.icon).toBe("lucide:star");

          const target = engine.createChildContainer({
            deferRemoteSync: true,
            name: "Target",
            organizationId: orgId,
            parentId: rootId,
          });
          const moved = engine.moveContainer(
            created.container.id,
            target.container.id,
          );
          expect(moved.moved).toBe(true);
          expect(moved.container.parentId).toBe(target.container.id);

          // Non-trash emptyTrash must refuse.
          expect(() => engine.emptyTrash(target.container.id)).toThrow();

          // Local-only delete works cleanly.
          const deleted = engine.deleteContainer(created.container.id);
          expect(deleted.mode).toBe("local");
          if (deleted.mode === "local") {
            expect(deleted.deleted).toBe(true);
          }

          // Synced folder move + cancel restores original parent.
          const syncedMove = "20000000-0000-4000-8000-000000000044";
          engine.upsertContainer({
            displayName: "SyncedMove",
            effectiveAccessLevel: "admin",
            id: syncedMove,
            organizationId: orgId,
            parentId: rootId,
            serverCreatedAt: "2026-04-07T00:00:01.000Z",
          });
          const movedSynced = engine.moveContainer(
            syncedMove,
            target.container.id,
          );
          expect(movedSynced.moved).toBe(true);
          expect(movedSynced.intentEnqueued).toBe(true);
          const cancelled = engine.cancelContainerMove(syncedMove);
          expect(cancelled.cancelled).toBe(true);
          expect(cancelled.restoredParentId).toBe(rootId);
        },
      );
    },
  );

  test.if(isNativeLibraryAvailable())(
    "executes relinkDocument, restoreDocumentContent, syncRefreshRootLane, and local seed + verify",
    () => {
      const defaultEngine = openNativeMemoryEngine({
        runtimePeerSeed: "ts-seed-default-denied",
      });
      try {
        defaultEngine.migrateSchema();
        expect(() =>
          defaultEngine.seedLocalSyncRefusals({
            organizationId: orgId,
            rootId,
            signingPrivateKeyBase64: encodeBase64(
              new Uint8Array(64).fill(0x21),
            ),
          }),
        ).toThrow(/local seeding commands are disabled/i);
      } finally {
        defaultEngine.close();
      }
      withRootedEngine(
        {
          allowLocalSeeding: true,
          blobEncryption: {
            key: new Uint8Array(32).fill(0x6b),
            namespace: "ts-seed-ns",
          },
          runtimePeerSeed: "ts-seed-peer-1",
        },
        (engine) => {
          const f1 = engine.createChildContainer({
            deferRemoteSync: true,
            name: "F1",
            organizationId: orgId,
            parentId: rootId,
          });
          const f2 = engine.createChildContainer({
            deferRemoteSync: true,
            name: "F2",
            organizationId: orgId,
            parentId: rootId,
          });

          engine.saveDocument({
            containerId: f1.container.id,
            documentId: "srv-doc-1",
            localId: "doc-1",
            organizationId: orgId,
            text: "Original text",
          });
          engine.saveDocument({
            containerId: f1.container.id,
            documentId: "srv-doc-1",
            localId: "doc-1",
            organizationId: orgId,
            runtimePeerSeed: "ts-seed-peer-2",
            text: "Edited text",
          });

          const relinked = engine.relinkDocument({
            localId: "doc-1",
            sourceContainerId: f1.container.id,
            targetContainerId: f2.container.id,
          });
          expect(relinked.changed).toBe(true);
          expect(relinked.intentEnqueued).toBe(true);
          expect(relinked.linkedContainerIds).toEqual([f2.container.id]);

          const restored = engine.restoreDocumentContent({
            localId: "doc-1",
            stopIndex: 0,
          });
          expect(restored.changed).toBe(true);
          expect(engine.readDocument("doc-1").text).toBe("Original text");

          // syncRefreshRootLane reports rootListingConfirmed fields.
          engine.syncInit({
            apiOrigin: "https://api.example",
            deviceId: "dev-1",
            userId: "user-1",
          });
          engine.syncSetSession({
            issuedAtMs: Date.now(),
            token: "tok-1",
            userId: "user-1",
          });
          const refreshed = engine.syncRefreshRootLane({
            confirmRootChildListing: true,
          });
          expect(refreshed.rootListingConfirmed).toBe(false);
          expect(refreshed.rootListingConfirmedGeneration).toBe(0);
          expect(refreshed.rootRefreshInProgress).toBe(true);

          // Local Continuity seed + verify + tamper detection.
          const signingKey = encodeBase64(new Uint8Array(64).fill(0x21));
          const assets = buildMinimalContinuityAssets();
          const seeded = engine.seedLocalContinuity({
            assets,
            organizationId: orgId,
            rootId,
            signingPrivateKeyBase64: signingKey,
            writerUserId: "user-1",
          });
          expect(seeded.documentsCreated).toBeGreaterThanOrEqual(3);
          expect(seeded.attachmentsWritten).toBe(1);

          const verified = engine.seedVerifyLocal({
            assets,
            rootId,
            signingPrivateKeyBase64: signingKey,
            writerUserId: "user-1",
          });
          expect(verified.verified).toBe(true);
          expect(verified.attachmentsVerified).toBe(1);

          const refusals = engine.seedLocalSyncRefusals({
            includeLocalSyncNotice: true,
            organizationId: orgId,
            rootId,
            signingPrivateKeyBase64: signingKey,
          });
          expect(refusals.fixtureCount).toBe(17);
          expect(refusals.noticeId).not.toBeNull();
        },
      );
    },
  );
});
