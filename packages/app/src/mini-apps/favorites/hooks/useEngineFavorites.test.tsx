import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  type EngineSliceView,
  type PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../../test/helpers/engine/mockEngineClient";
import {
  CREATED_AT,
  item,
} from "../../../../test/helpers/explorer/syncPanelFixtures";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { useEngineFavorites } from "./useEngineFavorites";

afterEach(cleanup);

const REFUSED = item({
  category: "access-lost",
  primaryRefusalCode: "write_access_denied",
  status: "error",
});

/** The slice with the one note of the fixture, which the server has. */
function favoritesSlice(): EngineSliceView<"favorites"> {
  const note = {
    documentId: REFUSED.remoteId,
    documentKind: "note",
    localId: REFUSED.localId,
    title: "Offline note",
    updatedAt: CREATED_AT,
  };
  const state = { containers: [], documents: [note] };
  return {
    error: null,
    revision: 1,
    slice: "favorites",
    state,
    status: "ready",
  };
}

test("a favorite note follows the write queue once the database is open", async () => {
  const engineSlice = favoritesSlice();
  let queue: ReadonlyArray<PendingWriteQueueItem> = [REFUSED];
  let reads = 0;
  const engine = createMockEngineClient();
  const engineSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(engine.client);
  const documentQueries = {
    listPendingWrites: async () => {
      reads += 1;
      return queue;
    },
  } as unknown as ContainerDocumentQueries;
  const input = { documentQueries, domainScope: createDomainScope() };
  const closed: Parameters<typeof useEngineFavorites>[0] = {
    ...input,
    dbStatus: "idle",
    engineSlice,
  };
  try {
    const hook = renderHook(useEngineFavorites, { initialProps: closed });
    const status = () =>
      hook.result.current?.documentsByLocalId.get(REFUSED.localId)?.syncState
        .status;
    expect(status()).toBe("synced");
    expect(reads).toBe(0);

    // Without notes there is nothing to read the queue for.
    const noNotes = {
      ...engineSlice,
      state: { containers: [], documents: [] },
    };
    hook.rerender({ ...input, dbStatus: "ready", engineSlice: noNotes });
    await Bun.sleep(20);
    expect(reads).toBe(0);

    hook.rerender({ ...input, dbStatus: "ready", engineSlice });
    await waitFor(() => expect(status()).toBe("blocked"));

    queue = [];
    act(() =>
      engine.emitSlice("sync-queues", {
        intents: [],
        notices: [],
        syncStatus: null,
      }),
    );
    await waitFor(() => expect(status()).toBe("synced"), { timeout: 3_000 });

    hook.rerender({ ...input, dbStatus: "ready", engineSlice: null });
    expect(hook.result.current).toBeNull();
  } finally {
    engineSpy.mockRestore();
  }
});
