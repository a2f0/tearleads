import { afterEach, describe, expect, it } from "bun:test";
import {
  createRustSliceStore,
  createRustViewModelSliceHub,
} from "@tearleads/app-domain/utils/rustViewModels";
import { SliceId } from "@tearleads/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useRustSliceSnapshot } from "./useTearleadsSubscription";

afterEach(cleanup);

describe("slice-scoped Rust ViewModel subscriptions", () => {
  it("isolates slice revisions and never re-renders unrelated slice subscribers", () => {
    const hub = createRustViewModelSliceHub("test-slice-isolation");
    try {
      const explorerStore = createRustSliceStore(hub, SliceId.EXPLORER, {
        count: 0,
      });
      const queuesStore = createRustSliceStore(hub, SliceId.SYNC_QUEUES, {
        pending: 0,
      });

      let explorerRenders = 0;
      let queuesRenders = 0;
      const explorerSliceEvents: number[] = [];
      const queuesSliceEvents: number[] = [];

      const unsubExplorerHub = hub.subscribeSlice(SliceId.EXPLORER, () => {
        explorerSliceEvents.push(
          Number(hub.getSliceRevision(SliceId.EXPLORER)),
        );
      });
      const unsubQueuesHub = hub.subscribeSlice(SliceId.SYNC_QUEUES, () => {
        queuesSliceEvents.push(
          Number(hub.getSliceRevision(SliceId.SYNC_QUEUES)),
        );
      });

      const explorerHook = renderHook(() => {
        explorerRenders += 1;
        return useRustSliceSnapshot(explorerStore);
      });
      const queuesHook = renderHook(() => {
        queuesRenders += 1;
        return useRustSliceSnapshot(queuesStore);
      });

      expect(explorerHook.result.current).toEqual({
        revision: 0n,
        state: { count: 0 },
      });
      expect(queuesHook.result.current).toEqual({
        revision: 0n,
        state: { pending: 0 },
      });
      expect(explorerRenders).toBe(1);
      expect(queuesRenders).toBe(1);

      act(() => {
        explorerStore.publish({ count: 1 });
      });

      expect(explorerHook.result.current).toEqual({
        revision: 1n,
        state: { count: 1 },
      });
      expect(explorerRenders).toBe(2);
      // Unrelated SYNC_QUEUES slice stayed at revision 0 and did not re-render.
      expect(queuesHook.result.current).toEqual({
        revision: 0n,
        state: { pending: 0 },
      });
      expect(queuesRenders).toBe(1);
      expect(explorerSliceEvents).toEqual([1]);
      expect(queuesSliceEvents).toEqual([]);

      act(() => {
        queuesStore.publish({ pending: 3 });
      });

      expect(queuesHook.result.current).toEqual({
        revision: 1n,
        state: { pending: 3 },
      });
      expect(queuesRenders).toBe(2);
      expect(explorerRenders).toBe(2);
      expect(queuesSliceEvents).toEqual([1]);

      unsubExplorerHub();
      unsubQueuesHub();
    } finally {
      hub.dispose();
    }
  });
});
