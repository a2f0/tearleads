import { describe, expect, test } from "bun:test";
import { openNativeMemoryEngine } from "@tearleads/core/native";
import {
  canonicalizeSliceKey,
  createInitialSliceMachineState,
  normalizeInvalidatedSlices,
  transitionEngineSliceMachine,
} from "./engineClientMachine";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "./index";

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("engineClientMachine", () => {
  test("drops stale out-of-order fetch responses and preserves reference stability", () => {
    const initial = createInitialSliceMachineState("explorer");
    const started1 = transitionEngineSliceMachine(initial, {
      requestId: 1,
      type: "START_FETCH",
    });
    const started2 = transitionEngineSliceMachine(started1.state, {
      requestId: 2,
      type: "START_FETCH",
    });

    const staleSnap: EngineSliceSnapshot<"explorer"> = {
      revision: 1,
      slice: "explorer",
      state: {
        containers: [],
        documents: [],
        searchContainerIds: [],
        searchDocumentIds: [],
      },
    };
    const staleResult = transitionEngineSliceMachine(started2.state, {
      requestId: 1,
      snapshot: staleSnap,
      type: "FETCH_SUCCEEDED",
    });
    expect(staleResult.viewChanged).toBe(false);
    expect(staleResult.state).toBe(started2.state);

    const freshSnap: EngineSliceSnapshot<"explorer"> = {
      revision: 2,
      slice: "explorer",
      state: {
        containers: [],
        documents: [],
        searchContainerIds: [],
        searchDocumentIds: [],
      },
    };
    const ready = transitionEngineSliceMachine(started2.state, {
      requestId: 2,
      snapshot: freshSnap,
      type: "FETCH_SUCCEEDED",
    });
    expect(ready.viewChanged).toBe(true);
    expect(ready.state.view.status).toBe("ready");
    expect(ready.state.view.revision).toBe(2);

    // Identical revision + state reuses the exact previous view reference.
    const started3 = transitionEngineSliceMachine(ready.state, {
      requestId: 3,
      type: "START_FETCH",
    });
    const unchanged = transitionEngineSliceMachine(started3.state, {
      requestId: 3,
      snapshot: freshSnap,
      type: "FETCH_SUCCEEDED",
    });
    expect(unchanged.viewChanged).toBe(false);
    expect(unchanged.state.view).toBe(ready.state.view);
  });

  test("marks in-flight fetch stale on INVALIDATED and schedules follow-up refetch", () => {
    const started = transitionEngineSliceMachine(
      createInitialSliceMachineState("calendar"),
      { requestId: 1, type: "START_FETCH" },
    );
    const invalidated = transitionEngineSliceMachine(started.state, {
      type: "INVALIDATED",
    });
    expect(invalidated.effect).toBeNull();
    expect(
      invalidated.state.status === "fetching" &&
        invalidated.state.staleWhileFetching,
    ).toBe(true);

    const done = transitionEngineSliceMachine(invalidated.state, {
      requestId: 1,
      snapshot: {
        revision: 1,
        slice: "calendar",
        state: { endDate: "2026-12-31", items: [], startDate: "2026-01-01" },
      },
      type: "FETCH_SUCCEEDED",
    });
    expect(done.effect).toEqual({ type: "SCHEDULE_REFETCH" });
  });

  test("canonicalizes slice param keys and normalizes canonical + legacy invalidations", () => {
    expect(canonicalizeSliceKey("explorer", undefined)).toBe("explorer");
    expect(canonicalizeSliceKey("explorer", {})).toBe("explorer");
    expect(
      canonicalizeSliceKey("explorer", {
        containerId: "c1",
        limit: 10,
        organizationId: undefined,
      }),
    ).toBe(canonicalizeSliceKey("explorer", { limit: 10, containerId: "c1" }));

    // When canonical slice IDs are present, legacy coarse tags are not over-expanded.
    expect(
      normalizeInvalidatedSlices(["explorer", "documents", "unknown-key"]),
    ).toEqual(["explorer"]);
    // Legacy-only invalidation tokens expand to their canonical slices.
    expect(normalizeInvalidatedSlices(["containers", "unknown-key"])).toEqual([
      "explorer",
      "favorites",
      "org-manager",
      "system-monitor",
    ]);
    expect(normalizeInvalidatedSlices(["blobs"])).toEqual([
      "document-session",
      "system-monitor",
    ]);
  });
});

describe("createEngineClient with direct NativeEngineHost transport", () => {
  test("provides useSyncExternalStore stability, strict slice isolation, and live updates", async () => {
    const nativeEngine = openNativeMemoryEngine();
    const client = createEngineClient(
      createDirectEngineTransport(nativeEngine, { closeHostOnClose: true }),
    );
    try {
      await client.dispatch({ method: "migrateSchema" });

      // Repeated unsubscribed getSnapshot calls return the identical frozen object.
      const before1 = client.getSnapshot("explorer", { containerId: "ctr-1" });
      const before2 = client.getSnapshot("explorer", { containerId: "ctr-1" });
      expect(before1).toBe(before2);
      expect(before1.status).toBe("loading");

      let explorerNotifies = 0;
      let calendarNotifies = 0;
      let contactsNotifies = 0;

      const unsubExplorer = client.subscribe(
        "explorer",
        () => {
          explorerNotifies += 1;
        },
        { containerId: "ctr-1", limit: 20 },
      );
      const unsubCalendar = client.subscribe(
        "calendar",
        () => {
          calendarNotifies += 1;
        },
        { endDate: "2026-12-31", startDate: "2026-01-01" },
      );
      const unsubContacts = client.subscribe("contacts", () => {
        contactsNotifies += 1;
      });

      await waitUntil(
        () =>
          client.getSnapshot("explorer", { limit: 20, containerId: "ctr-1" })
            .status === "ready" &&
          client.getSnapshot("calendar", {
            endDate: "2026-12-31",
            startDate: "2026-01-01",
          }).status === "ready" &&
          client.getSnapshot("contacts").status === "ready",
      );

      // Canonical param key lookup shares exact ready snapshot reference.
      const expReadyA = client.getSnapshot("explorer", {
        containerId: "ctr-1",
        limit: 20,
      });
      const expReadyB = client.getSnapshot("explorer", {
        limit: 20,
        containerId: "ctr-1",
      });
      expect(expReadyA).toBe(expReadyB);
      expect(explorerNotifies).toBe(1);
      expect(calendarNotifies).toBe(1);
      expect(contactsNotifies).toBe(1);

      // Upserting a container refreshes explorer ONLY (calendar & contacts stay isolated).
      const upserted = await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Projects",
          id: "ctr-1",
          organizationId: "org-1",
        },
      });
      expect(upserted).toEqual({ id: "ctr-1", kind: "containerUpserted" });

      await waitUntil(() => {
        const snap = client.getSnapshot("explorer", {
          containerId: "ctr-1",
          limit: 20,
        });
        return snap.status === "ready" && snap.state.containers.length === 1;
      });
      expect(explorerNotifies).toBe(2);
      expect(calendarNotifies).toBe(1);
      expect(contactsNotifies).toBe(1);

      // Saving a plain note updates explorer without waking contacts or calendar.
      const savedNote = await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: "ctr-1",
          documentKind: "note",
          fields: { title: "Roadmap" },
          localId: "doc-note-1",
          organizationId: "org-1",
          text: "Greenfield Rust ViewModels",
        },
      });
      expect(savedNote.kind).toBe("documentSaved");
      await waitUntil(() => {
        const snap = client.getSnapshot("explorer", {
          containerId: "ctr-1",
          limit: 20,
        });
        return snap.status === "ready" && snap.state.documents.length === 1;
      });
      expect(calendarNotifies).toBe(1);
      expect(contactsNotifies).toBe(1);

      // Saving a contact document wakes contacts (still leaving calendar untouched).
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: "ctr-1",
          documentKind: "contact",
          fields: {
            email: "alice@example.com",
            firstName: "Alice",
            lastName: "Rust",
          },
          localId: "doc-contact-1",
          organizationId: "org-1",
        },
      });
      await waitUntil(() => {
        const snap = client.getSnapshot("contacts");
        return snap.status === "ready" && snap.state.contacts.length === 1;
      });
      expect(contactsNotifies).toBe(2);
      expect(calendarNotifies).toBe(1);

      // Saving a todo_list with a dueDate updates calendar; completing it clears calendar
      // and MUST still invalidate calendar even though calendarItemCount drops to 0.
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: "ctr-1",
          documentKind: "todo_list",
          localId: "doc-todo-1",
          organizationId: "org-1",
          rows: [
            {
              fields: { dueDate: "2026-08-15", text: "Ship slices" },
              id: "task-1",
            },
          ],
        },
      });
      await waitUntil(() => {
        const snap = client.getSnapshot("calendar", {
          endDate: "2026-12-31",
          startDate: "2026-01-01",
        });
        return snap.status === "ready" && snap.state.items.length === 1;
      });
      expect(calendarNotifies).toBe(2);

      await client.dispatch({
        method: "saveDocument",
        params: {
          localId: "doc-todo-1",
          rows: [
            {
              fields: {
                completedAt: "2026-08-10T00:00:00Z",
                dueDate: "2026-08-15",
                text: "Ship slices",
              },
              id: "task-1",
            },
          ],
        },
      });
      await waitUntil(() => {
        const snap = client.getSnapshot("calendar", {
          endDate: "2026-12-31",
          startDate: "2026-01-01",
        });
        return snap.status === "ready" && snap.state.items.length === 0;
      });
      expect(calendarNotifies).toBe(3);

      // getRevisions() reports all 10 canonical slices with exact revisions.
      const revisions = await client.getRevisions();
      expect(revisions).toHaveLength(10);
      const revBySlice = new Map(revisions.map((r) => [r.slice, r.revision]));
      expect(revBySlice.get("explorer")).toBeGreaterThan(
        revBySlice.get("calendar") ?? 0,
      );

      unsubExplorer();
      unsubCalendar();
      unsubContacts();
    } finally {
      await client.close();
    }

    await expect(client.getRevisions()).rejects.toThrow(/closed/i);
  });

  test("rejects out-of-order async slice responses from a slow transport", async () => {
    const resolvers: Array<(res: EngineClientCommandResult) => void> = [];
    const transport: EngineTransport = {
      execute(_command: EngineClientCommand) {
        return new Promise<EngineClientCommandResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    };
    const client = createEngineClient(transport);
    try {
      const p1 = client.refreshSlice("runtime");
      const p2 = client.refreshSlice("runtime");
      expect(resolvers).toHaveLength(2);

      // Resolve newer request #2 FIRST with revision 2.
      resolvers[1]?.({
        kind: "sliceSnapshot",
        snapshot: {
          revision: 2,
          slice: "runtime",
          state: {
            authenticated: true,
            lifecycle: null,
            pausedOrganizationCount: 0,
            realtimeState: null,
            schemaVersion: 24,
            syncInitialized: false,
            tableCount: 44,
            treeReady: false,
            version: "0.1.0",
          },
        },
      });
      await p2;
      expect(client.getSnapshot("runtime").revision).toBe(2);

      // Resolve stale request #1 SECOND with revision 1 -> must NOT regress!
      resolvers[0]?.({
        kind: "sliceSnapshot",
        snapshot: {
          revision: 1,
          slice: "runtime",
          state: {
            authenticated: false,
            lifecycle: null,
            pausedOrganizationCount: 0,
            realtimeState: null,
            schemaVersion: 24,
            syncInitialized: false,
            tableCount: 44,
            treeReady: false,
            version: "0.1.0",
          },
        },
      });
      await p1;

      const finalView = client.getSnapshot("runtime");
      expect(finalView.status).toBe("ready");
      expect(finalView.revision).toBe(2);
      if (finalView.status === "ready") {
        expect(finalView.state.authenticated).toBe(true);
      }
    } finally {
      await client.close();
    }
  });

  test("org-policy-history push signal fires onPolicyHistoryUpdated without reloading org-manager slice", async () => {
    const pushRef: { current: EngineTransportPushHandlers | null } = {
      current: null,
    };
    let sliceFetches = 0;
    const transport: EngineTransport = {
      async execute(command) {
        if (command.method === "getSliceSnapshot") {
          sliceFetches += 1;
        }
        return {
          kind: "sliceSnapshot",
          snapshot: {
            revision: 1,
            slice: "org-manager",
            state: {
              organizations: [],
              pausedOrganizationIds: [],
              readModel: null,
              resumeResets: {},
            },
          },
        };
      },
      subscribePushEvents(handlers) {
        pushRef.current = handlers;
        return () => {
          pushRef.current = null;
        };
      },
    };
    const client = createEngineClient(transport);
    try {
      const unsubSlice = client.subscribe("org-manager", () => {});
      await Promise.resolve();
      const initialFetches = sliceFetches;
      let policyTicks = 0;
      const sliceEvents: ReadonlyArray<string>[] = [];
      const unsubPolicy = client.onPolicyHistoryUpdated?.(() => {
        policyTicks += 1;
      });
      const unsubInvalidated = client.onSlicesInvalidated?.((slices) => {
        sliceEvents.push(slices);
      });

      pushRef.current?.onInvalidateSlices?.(["org-policy-history"]);
      await Promise.resolve();

      expect(policyTicks).toBe(1);
      expect(sliceEvents).toEqual([]);
      expect(sliceFetches).toBe(initialFetches);

      // Engine restart re-announces org-policy-history too so listeners never miss progress.
      pushRef.current?.onEngineRestart?.();
      await Promise.resolve();
      expect(policyTicks).toBe(2);

      unsubPolicy?.();
      unsubInvalidated?.();
      unsubSlice();
    } finally {
      await client.close();
    }
  });
});
