import { describe, expect, mock, test } from "bun:test";
import type {
  AsyncEngineHost,
  EngineEnsureSystemContainerResult,
} from "@tearleads/core/engine-wasm";
import { dirtySlicesForRustCommand } from "../coLocatedRustPushHub";
import type { CoLocatedRustSyncEffectRunner } from "../coLocatedRustSyncRunner";
import { dispatchAsyncRustEngineCommand } from "../dispatch/coLocatedRustAsyncDispatch";
import { isCoLocatedRustEngineRequest } from "../protocol/coLocatedRustEngineProtocol";

const params = {
  deferRemoteSync: true,
  localCopyId: "copy",
  name: "Contacts",
  organizationId: "org-1",
  parentId: "root-1",
  systemSlot: "sys_v1_contacts",
};
const command = { method: "ensureSystemContainer", params } as const;

/** The account's folder was there already, and needed no change itself. */
function found(documentsMoved: boolean): EngineEnsureSystemContainerResult {
  return {
    container: {
      createdAt: "",
      effectiveAccessLevel: "admin",
      icon: null,
      id: "account",
      metadataDocumentId: "meta",
      name: "Contacts",
      organizationId: "org-1",
      parentId: "root-1",
      primaryDocumentId: null,
      systemSlot: "sys_v1_contacts",
      updatedAt: "",
    },
    created: false,
    documentsMoved,
    intentEnqueued: false,
    metadataUpdated: false,
    promoted: false,
  } as unknown as EngineEnsureSystemContainerResult;
}

describe("a device's own copy of a system folder", () => {
  test("is named in the request", () => {
    const request = { ...command, id: 1 };
    expect(isCoLocatedRustEngineRequest(request)).toBe(true);
    expect(
      isCoLocatedRustEngineRequest({
        ...request,
        params: { ...params, localCopyId: 7 },
      }),
    ).toBe(false);
  });

  test("is told to every view that shows its documents, once they moved", () => {
    const views = (documentsMoved: boolean) =>
      dirtySlicesForRustCommand(command, {
        kind: "systemContainerEnsured",
        result: found(documentsMoved),
      });
    expect(views(false)).toEqual([]);
    expect(views(true)).toEqual(
      expect.arrayContaining(["explorer", "contacts", "document-session"]),
    );
  });

  test("starts the upload of its documents once they moved", async () => {
    for (const documentsMoved of [true, false]) {
      const syncStep = mock(async () => ({}));
      const applyStatus = mock((_status: unknown) => {});
      await dispatchAsyncRustEngineCommand(
        {
          ensureSystemContainer: async () => found(documentsMoved),
          syncStep,
        } as unknown as AsyncEngineHost,
        command,
        {
          applyStatus,
          isSyncActive: () => true,
        } as unknown as CoLocatedRustSyncEffectRunner,
      );
      expect(applyStatus).toHaveBeenCalledTimes(documentsMoved ? 1 : 0);
    }
  });
});
