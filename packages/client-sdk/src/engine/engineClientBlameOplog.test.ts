import { describe, expect, test } from "bun:test";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/protocol/coLocatedRustEngineProtocol";
import { createDirectEngineTransport } from "./directEngineTransport";
import { createEngineClient } from "./engineClient";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";

describe("EngineClient oplog blame commands", () => {
  test("classifies oplog blame commands as read-only and validates protocol payloads", () => {
    const methods = [
      "inspectFieldHistory",
      "inspectRowHistory",
      "inspectDeletedRegions",
      "inspectDeletedRows",
    ] as const;
    expect(methods.every((m) => ENGINE_READ_ONLY_METHODS.has(m))).toBe(true);

    const valid: unknown[] = [
      {
        id: 1,
        method: "inspectFieldHistory",
        params: { fieldKey: "firstName", localId: "doc-1", stopIndex: 0 },
      },
      {
        id: 2,
        method: "inspectRowHistory",
        params: { localId: "doc-1", rowId: "row-1" },
      },
      {
        id: 3,
        method: "inspectDeletedRegions",
        params: { localId: "doc-1" },
      },
      {
        id: 4,
        method: "inspectDeletedRows",
        params: { appKind: "documents", localId: "doc-1" },
      },
    ];
    for (const sample of valid) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }

    const invalid: unknown[] = [
      {
        id: 10,
        method: "inspectFieldHistory",
        params: { fieldKey: "", localId: "doc-1" },
      },
      {
        id: 11,
        method: "inspectRowHistory",
        params: { localId: "doc-1", rowId: "" },
      },
      {
        id: 12,
        method: "inspectDeletedRegions",
        params: { localId: "" },
      },
      {
        id: 13,
        method: "inspectDeletedRows",
        params: { localId: "doc-1", stopIndex: -2 },
      },
    ];
    for (const sample of invalid) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
    }
  });

  test.skipIf(!isNativeLibraryAvailable())(
    "dispatches oplog blame commands over DirectEngineTransport",
    async () => {
      const host = openNativeMemoryEngine({
        runtimePeerSeed: "sdk-oplog-blame-seed",
      });
      const client = createEngineClient(createDirectEngineTransport(host));
      try {
        await client.dispatch({ method: "migrateSchema" });
        const root = await client.dispatch({
          method: "bootstrapLocalRootContainer",
        });
        if (root.kind !== "localRootBootstrapped") {
          throw new Error("expected localRootBootstrapped");
        }
        await client.dispatch({
          method: "saveDocument",
          params: {
            containerId: root.result.containerId,
            documentKind: "contact",
            fields: { firstName: "Ada" },
            localId: "sdk-oplog-1",
            rows: [{ fields: { email: "ada@v1" }, id: "row-1" }],
            text: "Alpha secret Omega",
          },
        });
        await client.dispatch({
          method: "openDocumentSession",
          params: { localId: "sdk-oplog-1" },
        });
        await client.dispatch({
          method: "applyDocumentSessionEdit",
          params: {
            edit: { key: "firstName", kind: "setField", value: "Grace" },
            localId: "sdk-oplog-1",
          },
        });
        await client.dispatch({
          method: "applyDocumentSessionEdit",
          params: {
            edit: { deleteLen: 7, insert: "", kind: "spliceText", pos: 6 },
            localId: "sdk-oplog-1",
          },
        });
        await client.dispatch({
          method: "applyDocumentSessionEdit",
          params: {
            edit: { kind: "deleteRow", rowId: "row-1" },
            localId: "sdk-oplog-1",
          },
        });
        await client.dispatch({
          localId: "sdk-oplog-1",
          method: "closeDocumentSession",
        });

        const fieldHistory = await client.dispatch({
          method: "inspectFieldHistory",
          params: { fieldKey: "firstName", localId: "sdk-oplog-1" },
        });
        expect(fieldHistory.kind).toBe("fieldHistory");
        if (fieldHistory.kind === "fieldHistory") {
          expect(fieldHistory.result.entries.map((e) => e.value)).toEqual([
            "Ada",
            "Grace",
          ]);
        }

        const rowHistory = await client.dispatch({
          method: "inspectRowHistory",
          params: { localId: "sdk-oplog-1", rowId: "row-1" },
        });
        expect(rowHistory.kind).toBe("rowHistory");
        if (rowHistory.kind === "rowHistory") {
          expect(rowHistory.result.entries.map((e) => e.action)).toEqual([
            "created",
            "deleted",
          ]);
        }

        const deletedRegions = await client.dispatch({
          method: "inspectDeletedRegions",
          params: { localId: "sdk-oplog-1" },
        });
        expect(deletedRegions.kind).toBe("deletedRegions");
        if (deletedRegions.kind === "deletedRegions") {
          expect(deletedRegions.result.regions[0]?.text).toBe("secret ");
        }

        const deletedRows = await client.dispatch({
          method: "inspectDeletedRows",
          params: { localId: "sdk-oplog-1" },
        });
        expect(deletedRows.kind).toBe("deletedRows");
        if (deletedRows.kind === "deletedRows") {
          expect(deletedRows.result.rows[0]?.rowId).toBe("row-1");
        }
      } finally {
        await client.close();
      }
    },
  );
});
