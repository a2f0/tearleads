import { expect, test } from "bun:test";
import type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";
import { createInitialStoreState } from "./engineDocumentStoreState";

function runtime(documentContainerId: string | null): DocumentsRuntime {
  return {
    auth: { userId: "alice" },
    state: { containerId: "shared", documentContainerId },
  } as unknown as DocumentsRuntime;
}

test("a document without a folder takes the verified root, not the selected folder", () => {
  expect(
    createInitialStoreState(runtime("own-root"), {}).config.containerId,
  ).toBe("own-root");
  expect(
    createInitialStoreState(runtime(null), {}).config.containerId,
  ).toBeNull();
  expect(
    createInitialStoreState(runtime("own-root"), { containerId: "chosen" })
      .config.containerId,
  ).toBe("chosen");
});
