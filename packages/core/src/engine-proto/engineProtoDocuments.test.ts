import { describe, expect, test } from "bun:test";
import {
  captureCoreErrorCode,
  openMemoryEngineWasmHost,
} from "../engine-wasm/engineWasm.testUtils";
import { createEngineProtoClients } from "../engineWasm";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import { openNativeMemoryEngine } from "../native";
import {
  buildRestoreDocumentContentRequest,
  buildSaveDocumentRequest,
} from "./engineProtoDocumentMappers";
import {
  buildApplyDocumentSessionEditRequest,
  buildOpenDocumentSessionRequest,
} from "./engineProtoSessionMappers";

describe("EngineDocumentService & EngineDocumentSessionService Protobuf parity", () => {
  test("EngineWasmHost and NativeEngineHost match across document CRUD, relink, restore, blame, and sessions", async () => {
    const { close, host } = await openMemoryEngineWasmHost();
    const native = openNativeMemoryEngine({
      runtimePeerSeed: "doc-proto-native-seed",
    });
    try {
      for (const engine of [host, native]) {
        engine.migrateSchema();
        engine.bootstrapLocalRootContainer({
          containerId: "root-d1",
          organizationId: "org-d1",
        });
        const f1 = engine.createChildContainer({
          containerId: "folder-1",
          deferRemoteSync: true,
          name: "Folder 1",
          organizationId: "org-d1",
          parentId: "root-d1",
        });
        const f2 = engine.createChildContainer({
          containerId: "folder-2",
          deferRemoteSync: true,
          name: "Folder 2",
          organizationId: "org-d1",
          parentId: "root-d1",
        });

        const saved1 = engine.saveDocument({
          containerId: f1.container.id,
          documentId: "srv-doc-1",
          documentKind: "note",
          fields: { tag: "v1" },
          icon: "lucide:file-text",
          localId: "doc-1",
          organizationId: "org-d1",
          rows: [{ fields: { k: "v" }, id: "row-1" }],
          runtimePeerSeed: "doc-seed-a",
          text: "First revision",
          userId: "user-1",
        });
        expect(saved1.localId).toBe("doc-1");
        expect(saved1.title).toBe("First revision");

        engine.saveDocument({
          containerId: f1.container.id,
          documentId: "srv-doc-1",
          documentKind: "note",
          localId: "doc-1",
          organizationId: "org-d1",
          runtimePeerSeed: "doc-seed-b",
          text: "Second revision",
          userId: "user-1",
        });

        const read = engine.readDocument("doc-1");
        expect(read.text).toBe("Second revision");
        const peer = read.rows[0]?.createdByPeer ?? "";
        expect(BigInt(peer)).toBeGreaterThan(0n);
        expect(read.rows).toMatchObject([
          {
            fieldEditors: { k: peer },
            fields: { k: "v" },
            updatedByPeer: peer,
          },
        ]);
        expect(read.fields).toMatchObject({ tag: "v1" });

        const docs = engine.listDocuments(f1.container.id);
        expect(docs).toHaveLength(1);
        expect(docs[0]?.localId).toBe("doc-1");

        const added = engine.relinkDocument({
          addContainerIds: [f2.container.id],
          localId: "doc-1",
        });
        expect(added.primaryContainerId).toBe(f1.container.id);
        expect(engine.listDocumentContainerLinks("srv-doc-1")).toEqual([
          f1.container.id,
          f2.container.id,
        ]);

        const hist = engine.listDocumentHistory("doc-1", {
          includePayloads: true,
          limit: 10,
        });
        expect(hist.length).toBeGreaterThanOrEqual(2);
        expect(hist[0]?.updateData).toBeDefined();

        const relinked = engine.relinkDocument({
          localId: "doc-1",
          sourceContainerId: f1.container.id,
          targetContainerId: f2.container.id,
        });
        expect(relinked.primaryContainerId).toBe(f2.container.id);

        const restored = engine.restoreDocumentContent({
          localId: "doc-1",
          stopIndex: 0,
          userId: "user-1",
        });
        expect(restored.changed).toBe(true);
        expect(engine.readDocument("doc-1").text).toBe("First revision");

        const copied = engine.copyDocument({
          containerId: f1.container.id,
          sourceLocalId: "doc-1",
          userId: "user-2",
        });
        expect(copied.skippedAttachmentNames).toEqual([]);
        expect(copied.saved.localId).not.toBe("doc-1");
        expect(engine.readDocument(copied.saved.localId)).toMatchObject({
          rows: [{ createdBy: "user-2", fields: { k: "v" } }],
          text: "First revision",
        });

        const blame = engine.inspectDocumentBlame({ localId: "doc-1" });
        expect(blame.stopCount).toBeGreaterThanOrEqual(2);
        expect(blame.blame.documentKind).toBe("note");

        const backfill = engine.runIndexBackfillBatch({ batchLimit: 25 });
        expect(backfill.done).toBe(true);

        // Session lifecycle: open, stageOnly, flush, inspectDocumentHistory, close.
        const opened = engine.openDocumentSession({
          containerId: f2.container.id,
          createIfMissing: true,
          documentKind: "contact",
          initialFields: { firstName: "Ada", lastName: "Lovelace" },
          initialText: "Bio",
          localId: "sess-1",
          organizationId: "org-d1",
          userId: "user-1",
        });
        expect(opened.created).toBe(true);
        expect(opened.title).toBe("Ada Lovelace");

        const staged = engine.applyDocumentSessionEdit({
          commitMode: "stageOnly",
          edit: {
            edits: [
              { deleteLen: 0, insert: " notes", kind: "spliceText", pos: 3 },
              {
                kind: "patchFields",
                patch: { nickname: "Countess" },
              },
            ],
            kind: "batch",
          },
          localId: "sess-1",
        });
        expect(staged.unsavedLocalEdits).toBe(true);
        expect(staged.persisted).toBe(false);
        expect(staged.text).toBe("Bio notes");
        expect(staged.title).toBe("Countess");

        const flushed = engine.applyDocumentSessionEdit({
          action: "flush",
          localId: "sess-1",
        });
        expect(flushed.unsavedLocalEdits).toBe(false);
        expect(flushed.persisted).toBe(true);

        const inspected = engine.inspectDocumentHistory({
          includeBlame: true,
          includeDiff: true,
          includeFoundingUpdate: true,
          localId: "sess-1",
          stopIndex: 0,
        });
        expect(inspected.stopCount).toBeGreaterThanOrEqual(1);
        expect(inspected.view?.text).toBe("Bio notes");
        expect(inspected.foundingUpdate).not.toBeNull();
        expect(inspected.blame).not.toBeNull();

        const emptySnap = engine.inspectDocumentHistory({
          includeDiff: false,
          localId: "empty-snap",
          snapshotBase64: "",
        });
        expect(emptySnap.stopCount).toBe(0);

        const closed = engine.closeDocumentSession("sess-1");
        expect(closed).toEqual({
          closed: true,
          discardedUnsavedEdits: false,
          localId: "sess-1",
        });

        const refusedWrongFolder = engine.purgeDocument("sess-1", undefined, {
          expectedContainerId: f1.container.id,
        });
        expect(refusedWrongFolder).toMatchObject({
          deleted: false,
          documentId: "sess-1",
          mode: "local",
        });

        const purged = engine.purgeDocument("sess-1", undefined, {
          expectedContainerId: f2.container.id,
        });
        expect(purged).toMatchObject({
          deleted: true,
          documentId: "sess-1",
          mode: "local",
        });

        const refusedWithoutFolder = engine.deleteDocument("doc-1", {
          force: true,
          onlyIf: "without-folder",
        });
        expect(refusedWithoutFolder.deleted).toBe(false);
        const refusedNeverSent = engine.deleteDocument("doc-1", {
          force: true,
          onlyIf: "never-sent",
        });
        expect(refusedNeverSent.deleted).toBe(false);
        const deleted = engine.deleteDocument("doc-1", {
          force: true,
          purgeBlobs: false,
        });
        expect(deleted).toEqual({
          deleted: true,
          failedBlobKeys: [],
          localId: "doc-1",
          purgedBlobCount: 0,
        });
      }

      // Lone UTF-16 surrogate rejected client-side before wire dispatch.
      const clients = createEngineProtoClients(host.protoTransport());
      expect(
        captureCoreErrorCode(() =>
          clients.documents.readDocument({ localId: "bad\uD800doc" }),
        ),
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(
        captureCoreErrorCode(() =>
          clients.sessions.closeDocumentSession({
            discardUnsaved: false,
            localId: "bad\uD800sess",
          }),
        ),
      ).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      native.close();
      close();
    }
  });

  test("runtimePeerSeed semantics match legacy JSON: save/open allow override while restore forces host seed", () => {
    const hostSeed = "host-seed";
    const callerSeed = "caller-seed";
    expect(
      buildSaveDocumentRequest(
        { localId: "d1", runtimePeerSeed: callerSeed },
        hostSeed,
      ).runtimePeerSeed,
    ).toBe(callerSeed);
    expect(
      buildOpenDocumentSessionRequest(
        { localId: "d1", runtimePeerSeed: callerSeed },
        hostSeed,
      ).runtimePeerSeed,
    ).toBe(callerSeed);
    expect(
      buildRestoreDocumentContentRequest(
        { localId: "d1", runtimePeerSeed: callerSeed, stopIndex: 0 },
        hostSeed,
      ).runtimePeerSeed,
    ).toBe(hostSeed);
  });

  test("rejects lone UTF-16 surrogates in map/oneof document & session payloads and validates action/commitMode", () => {
    const bad = "bad\uD800val";
    const checks: ReadonlyArray<() => unknown> = [
      () =>
        buildSaveDocumentRequest(
          { fields: { title: bad }, localId: "d1" },
          "seed",
        ),
      () =>
        buildSaveDocumentRequest(
          { fields: { [bad]: "ok" }, localId: "d1" },
          "seed",
        ),
      () =>
        buildSaveDocumentRequest(
          { localId: "d1", rows: [{ fields: { a: bad }, id: "r1" }] },
          "seed",
        ),
      () =>
        buildOpenDocumentSessionRequest(
          { initialFields: { a: bad }, localId: "d1" },
          "seed",
        ),
      () =>
        buildRestoreDocumentContentRequest(
          { content: { text: bad }, localId: "d1" },
          "seed",
        ),
      () =>
        buildRestoreDocumentContentRequest(
          {
            content: { structuredFields: { k: bad }, text: "ok" },
            localId: "d1",
          },
          "seed",
        ),
      () =>
        buildApplyDocumentSessionEditRequest({
          edit: { kind: "setText", text: bad },
          localId: "d1",
        }),
      () =>
        buildApplyDocumentSessionEditRequest({
          edit: { deleteLen: 0, insert: bad, kind: "spliceText", pos: 0 },
          localId: "d1",
        }),
      () =>
        buildApplyDocumentSessionEditRequest({
          edit: { kind: "patchFields", patch: { k: bad } },
          localId: "d1",
        }),
      () =>
        buildApplyDocumentSessionEditRequest({
          edit: { kind: "patchFields", patch: { [bad]: "ok" } },
          localId: "d1",
        }),
      () =>
        buildApplyDocumentSessionEditRequest({
          edit: {
            kind: "upsertRow",
            fields: { col: bad },
            rowId: "r1",
          },
          localId: "d1",
        }),
    ];
    for (const run of checks) {
      expect(captureCoreErrorCode(run)).toBe(ErrorCode.INVALID_ARGUMENT);
    }

    // `{ action: undefined, edit }` routes to the edit branch instead of misinterpreting `action`.
    const editWithUndefinedAction = buildApplyDocumentSessionEditRequest(
      JSON.parse(
        JSON.stringify({
          edit: { kind: "setText", text: "ok" },
          localId: "d1",
        }),
      ),
    );
    expect(editWithUndefinedAction.operation.case).toBe("editOperation");
    const explicitUndefinedAction = Object.assign(
      { action: undefined },
      { edit: { kind: "setText" as const, text: "ok" }, localId: "d1" },
    );
    expect(
      buildApplyDocumentSessionEditRequest(explicitUndefinedAction).operation
        .case,
    ).toBe("editOperation");

    // Unknown action or commitMode must fail closed instead of falling through.
    const badCommitMode = JSON.parse(
      JSON.stringify({
        commitMode: "bogus",
        edit: { kind: "setText", text: "ok" },
        localId: "d1",
      }),
    );
    expect(
      captureCoreErrorCode(() =>
        buildApplyDocumentSessionEditRequest(badCommitMode),
      ),
    ).toBe(ErrorCode.INVALID_ARGUMENT);
    const badAction = JSON.parse(
      JSON.stringify({ action: "bogus", localId: "d1" }),
    );
    expect(
      captureCoreErrorCode(() =>
        buildApplyDocumentSessionEditRequest(badAction),
      ),
    ).toBe(ErrorCode.INVALID_ARGUMENT);
    const badSpliceEncoding = JSON.parse(
      JSON.stringify({
        edit: {
          deleteLen: 0,
          encoding: "latin1",
          insert: "x",
          kind: "spliceText",
          pos: 0,
        },
        localId: "d1",
      }),
    );
    expect(
      captureCoreErrorCode(() =>
        buildApplyDocumentSessionEditRequest(badSpliceEncoding),
      ),
    ).toBe(ErrorCode.INVALID_ARGUMENT);

    // `undefined` field entries in save/patch maps are omitted rather than clearing fields.
    const fieldsWithUndefined: Record<string, string | null> = Object.assign(
      {},
      JSON.parse(JSON.stringify({ remove: null, set: "v" })),
      { keep: undefined },
    );
    const saveWithUndefined = buildSaveDocumentRequest(
      { fields: fieldsWithUndefined, localId: "d1" },
      "seed",
    );
    expect(Object.keys(saveWithUndefined.fields).sort()).toEqual([
      "remove",
      "set",
    ]);

    // `__proto__` keys are preserved safely via Object.fromEntries.
    const protoKey = ["__", "proto", "__"].join("");
    const protoKeyFields: Record<string, string | null> = Object.fromEntries([
      [protoKey, "safe-val"],
    ]);
    const saveWithProtoKey = buildSaveDocumentRequest(
      { fields: protoKeyFields, localId: "d1" },
      "seed",
    );
    expect(Object.hasOwn(saveWithProtoKey.fields, protoKey)).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(saveWithProtoKey.fields, protoKey)?.value,
    ).toEqual({ value: "safe-val" });
  });

  test("covers deleteRow, settleDeferredInitialUpdate, and markRelinkedElsewhere over Protobuf", () => {
    const engine = openNativeMemoryEngine({
      runtimePeerSeed: "proto-session-extra-seed",
    });
    try {
      engine.migrateSchema();
      const root = engine.bootstrapLocalRootContainer().containerId;
      const opened = engine.openDocumentSession({
        containerId: root,
        createIfMissing: true,
        deferInitialUpdate: true,
        documentKind: "database",
        localId: "db-doc-1",
      });
      expect(opened.deferInitialUpdate).toBe(true);

      const withRow = engine.applyDocumentSessionEdit({
        edit: {
          fields: { title: "Row 1" },
          kind: "upsertRow",
          rowId: "r-1",
        },
        localId: "db-doc-1",
      });
      expect(withRow.rows.map((r) => r.id)).toEqual(["r-1"]);

      const afterDeleteRow = engine.applyDocumentSessionEdit({
        edit: { kind: "deleteRow", rowId: "r-1" },
        localId: "db-doc-1",
      });
      expect(afterDeleteRow.rows).toEqual([]);

      const settled = engine.applyDocumentSessionEdit({
        action: "settleDeferredInitialUpdate",
        localId: "db-doc-1",
      });
      expect(settled.deferInitialUpdate).toBe(false);

      const relinked = engine.applyDocumentSessionEdit({
        action: "markRelinkedElsewhere",
        localId: "db-doc-1",
      });
      expect(relinked.relinkedElsewhere).toBe(true);
      expect(relinked.writeAccess).toBe("relinked_elsewhere");
    } finally {
      engine.close();
    }
  });
});
