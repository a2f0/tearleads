import { describe, expect, test } from "bun:test";
import { openMemoryEngineWasmHost } from "../engine-wasm/engineWasm.testUtils";
import { openNativeMemoryEngine } from "../native";

describe("EngineDocumentService oplog blame RPC parity", () => {
  test("EngineWasmHost and NativeEngineHost match across field history, row history, deleted regions, and deleted rows", async () => {
    const { close, host } = await openMemoryEngineWasmHost();
    const native = openNativeMemoryEngine({
      runtimePeerSeed: "oplog-proto-native-seed",
    });
    try {
      for (const engine of [host, native]) {
        engine.migrateSchema();
        const root = engine.bootstrapLocalRootContainer({
          containerId: "root-oplog-1",
          organizationId: "org-oplog-1",
        }).containerId;

        engine.saveDocument({
          containerId: root,
          documentId: "srv-oplog-1",
          documentKind: "contact",
          fields: { firstName: "Ada" },
          localId: "oplog-1",
          organizationId: "org-oplog-1",
          rows: [{ fields: { email: "ada@v1" }, id: "row-1" }],
          runtimePeerSeed: "seed-alice-ts",
          text: "Hello secret world",
          userId: "user-alice",
        });

        engine.openDocumentSession({
          localId: "oplog-1",
          runtimePeerSeed: "seed-bob-ts",
          userId: "user-bob",
        });
        engine.applyDocumentSessionEdit({
          edit: { key: "firstName", kind: "setField", value: "Grace" },
          localId: "oplog-1",
        });
        engine.applyDocumentSessionEdit({
          edit: {
            fields: { email: "grace@v2" },
            kind: "upsertRow",
            rowId: "row-1",
          },
          localId: "oplog-1",
        });
        engine.applyDocumentSessionEdit({
          edit: {
            deleteLen: 7,
            insert: "",
            kind: "spliceText",
            pos: 6,
          },
          localId: "oplog-1",
        });
        engine.applyDocumentSessionEdit({
          edit: { kind: "deleteRow", rowId: "row-1" },
          localId: "oplog-1",
        });
        engine.closeDocumentSession("oplog-1");

        const fieldHistory = engine.inspectFieldHistory({
          fieldKey: "firstName",
          localId: "oplog-1",
        });
        expect(fieldHistory.localId).toBe("oplog-1");
        expect(fieldHistory.fieldKey).toBe("firstName");
        expect(fieldHistory.entries.map((entry) => entry.value)).toEqual([
          "Ada",
          "Grace",
        ]);

        const rowHistory = engine.inspectRowHistory({
          localId: "oplog-1",
          rowId: "row-1",
        });
        expect(rowHistory.entries.map((entry) => entry.action)).toEqual([
          "created",
          "updated",
          "deleted",
        ]);

        const deletedRegions = engine.inspectDeletedRegions({
          localId: "oplog-1",
        });
        expect(deletedRegions.regions).toHaveLength(1);
        expect(deletedRegions.regions[0]?.text).toBe("secret ");

        const deletedRows = engine.inspectDeletedRows({ localId: "oplog-1" });
        expect(deletedRows.rows).toHaveLength(1);
        expect(deletedRows.rows[0]?.rowId).toBe("row-1");
        expect(deletedRows.rows[0]?.fields).toEqual({ email: "grace@v2" });
      }
    } finally {
      native.close();
      close();
    }
  });
});
