import { describe, expect, mock, test } from "bun:test";
import type { EngineCheckedDocumentFile } from "@tearleads/core/engine-wasm";
import { ENGINE_READ_ONLY_METHODS } from "../../engine/engineReadOnlyMethods";
import { dispatchExtraEngineCommand } from "./coLocatedRustEngineExtraDispatch";
import { isCoLocatedRustEngineRequest } from "./coLocatedRustEngineProtocol";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

const file = { contentSha256: "a".repeat(64), slotId: "slot" };
const command = {
  files: [file],
  localId: "note",
  method: "checkDocumentFiles",
} as const;

describe("a check of the files of a document", () => {
  test("needs the document, and the slot and the content of each file", () => {
    const accepts = (changes: Record<string, unknown>) =>
      isCoLocatedRustEngineRequest({ ...command, id: 1, ...changes });
    expect(accepts({})).toBe(true);
    expect(accepts({ files: [] })).toBe(true);
    expect(accepts({ localId: "" })).toBe(false);
    expect(accepts({ files: undefined })).toBe(false);
    expect(accepts({ files: [file, null] })).toBe(false);
    expect(accepts({ files: [{ ...file, slotId: "" }] })).toBe(false);
    expect(accepts({ files: [{ slotId: "slot" }] })).toBe(false);
  });

  test("asks the engine and changes nothing", () => {
    const held: EngineCheckedDocumentFile = {
      slotId: "slot",
      state: "held",
      storageKey: "blob-1",
    };
    const checkDocumentFiles = mock((..._asked: ReadonlyArray<unknown>) => [
      held,
    ]);
    const payload = dispatchExtraEngineCommand(
      { checkDocumentFiles } as unknown as Parameters<
        typeof dispatchExtraEngineCommand
      >[0],
      command,
      {
        isSyncActive: () => true,
      } as unknown as CoLocatedRustSyncEffectRunner,
    );
    expect(payload).toEqual({ files: [held], kind: "documentFilesChecked" });
    expect(checkDocumentFiles.mock.calls).toEqual([["note", [file]]]);
    expect(ENGINE_READ_ONLY_METHODS.has("checkDocumentFiles")).toBe(true);
  });
});
