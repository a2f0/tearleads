import { afterEach, describe, expect, it } from "bun:test";
import {
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useEngineSliceSnapshot } from "./useTearleadsSubscription";

afterEach(cleanup);

describe("live EngineClient ViewModel slice subscriptions", () => {
  it("isolates slice invalidations, stabilizes inline params, and returns null without a client", async () => {
    let explorerRevision = 1;
    let queuesRevision = 1;
    let explorerContainerCount = 0;
    let queueNoticeCount = 0;
    let pushHandlers: EngineTransportPushHandlers | null = null;
    const requestedKeys: string[] = [];

    const transport: EngineTransport = {
      async close() {},
      async execute(command) {
        if (command.method !== "getSliceSnapshot") {
          return { kind: "closed" };
        }
        requestedKeys.push(
          `${command.slice}:${JSON.stringify(command.params ?? null)}`,
        );
        if (command.slice === "explorer") {
          const snapshot: EngineSliceSnapshot<"explorer"> = {
            revision: explorerRevision,
            slice: "explorer",
            state: {
              containers: Array.from(
                { length: explorerContainerCount },
                (_, index) => ({
                  displayName: `Folder ${index}`,
                  effectiveAccessLevel: "write",
                  id: `container-${index}`,
                  localUpdatedAt: "2026-01-01T00:00:00Z",
                  organizationId: "org-1",
                  parentId: null,
                  rootLaneMember: true,
                  systemSlot: null,
                }),
              ),
              documents: [],
              searchContainerIds: [],
              searchDocumentIds: [],
            },
          };
          return { kind: "sliceSnapshot", snapshot };
        }
        const snapshot: EngineSliceSnapshot<"sync-queues"> = {
          revision: queuesRevision,
          slice: "sync-queues",
          state: {
            intents: [],
            notices: Array.from({ length: queueNoticeCount }, (_, index) => ({
              createdAt: "2026-01-01T00:00:00Z",
              id: `notice-${index}`,
              kind: "refusal",
              message: "Notice",
              objectId: `obj-${index}`,
              organizationId: "org-1",
              refusalCode: "conflict",
            })),
            syncStatus: null,
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      },
      subscribePushEvents(handlers) {
        pushHandlers = handlers;
        return () => {
          pushHandlers = null;
        };
      },
    };

    const nullHook = renderHook(() => useEngineSliceSnapshot(null, "explorer"));
    expect(nullHook.result.current).toBeNull();

    const client = createEngineClient(transport);
    try {
      const renders = { explorer: 0, "sync-queues": 0 };
      /** Invalidates one slice: the subscriber of the other must not render. */
      const invalidate = async (
        slice: keyof typeof renders,
        other: keyof typeof renders,
        expectUpdated: () => void,
      ) => {
        const otherRenders = renders[other];
        act(() => {
          pushHandlers?.onInvalidateSlices?.([slice]);
        });
        await waitFor(expectUpdated);
        expect(renders[other]).toBe(otherRenders);
      };

      const explorerHook = renderHook(
        ({ tick }: { readonly tick: number }) => {
          void tick;
          renders.explorer += 1;
          return useEngineSliceSnapshot(client, "explorer", {
            limit: 10,
            organizationId: "org-1",
          });
        },
        { initialProps: { tick: 0 } },
      );
      const queuesHook = renderHook(() => {
        renders["sync-queues"] += 1;
        return useEngineSliceSnapshot(client, "sync-queues");
      });

      await waitFor(() => {
        expect(explorerHook.result.current?.status).toBe("ready");
        expect(queuesHook.result.current?.status).toBe("ready");
      });

      const snapshotCountAfterLoad = requestedKeys.length;
      explorerHook.rerender({ tick: 1 });
      expect(requestedKeys.length).toBe(snapshotCountAfterLoad);

      explorerRevision = 2;
      explorerContainerCount = 2;
      await invalidate("explorer", "sync-queues", () => {
        expect(explorerHook.result.current?.revision).toBe(2);
        expect(explorerHook.result.current?.state?.containers).toHaveLength(2);
      });
      expect(queuesHook.result.current?.revision).toBe(1);

      queuesRevision = 2;
      queueNoticeCount = 3;
      await invalidate("sync-queues", "explorer", () => {
        expect(queuesHook.result.current?.revision).toBe(2);
        expect(queuesHook.result.current?.state?.notices).toHaveLength(3);
      });
    } finally {
      await client.close();
    }
  });
});
