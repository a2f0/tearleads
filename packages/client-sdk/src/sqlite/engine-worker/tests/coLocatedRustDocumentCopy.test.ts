import { describe, expect, mock, test } from "bun:test";
import type {
  AsyncEngineHost,
  EngineCopyDocumentResult,
} from "@tearleads/core/engine-wasm";
import { dirtySlicesForRustCommand } from "../coLocatedRustPushHub";
import type { CoLocatedRustSyncEffectRunner } from "../coLocatedRustSyncRunner";
import { dispatchAsyncRustEngineCommand } from "../dispatch/coLocatedRustAsyncDispatch";
import { isCoLocatedRustEngineRequest } from "../protocol/coLocatedRustEngineProtocol";

const params = { containerId: "folder", sourceLocalId: "source" };
const command = { method: "copyDocument", params } as const;

function copied(documentKind: string): EngineCopyDocumentResult {
  return {
    saved: {
      calendarChanged: false,
      calendarItemCount: 0,
      contactChanged: false,
      contactProjected: false,
      documentKind,
      localId: "copy",
      queuedUpdateId: "update",
      searchIndexed: true,
      snapshotEndVersion: "",
      title: "A plan",
    },
    skippedAttachmentNames: [],
  };
}

describe("a copy of a document", () => {
  test("needs the document and the folder", () => {
    const accepts = (changes: Record<string, unknown>) =>
      isCoLocatedRustEngineRequest({
        ...command,
        id: 1,
        params: { ...params, ...changes },
      });
    expect(accepts({})).toBe(true);
    expect(accepts({ userId: "user-1" })).toBe(true);
    expect(accepts({ sourceLocalId: "" })).toBe(false);
    expect(accepts({ containerId: undefined })).toBe(false);
    expect(accepts({ userId: 7 })).toBe(false);
  });

  test("is told to the views of its kind", () => {
    const views = (kind: string) =>
      dirtySlicesForRustCommand(command, {
        kind: "documentCopied",
        result: copied(kind),
      });
    expect(views("note")).toContain("explorer");
    expect(views("note")).not.toContain("contacts");
    expect(views("contact")).toContain("contacts");
  });

  test("starts its upload", async () => {
    const applyStatus = mock((_status: unknown) => {});
    const payload = await dispatchAsyncRustEngineCommand(
      {
        copyDocument: async () => copied("note"),
        syncStep: async () => ({}),
      } as unknown as AsyncEngineHost,
      command,
      {
        applyStatus,
        isSyncActive: () => true,
      } as unknown as CoLocatedRustSyncEffectRunner,
    );
    expect(payload).toEqual({ kind: "documentCopied", result: copied("note") });
    expect(applyStatus).toHaveBeenCalledTimes(1);
  });
});
