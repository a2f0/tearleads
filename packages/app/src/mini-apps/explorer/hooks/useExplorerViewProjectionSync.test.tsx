import { afterEach, expect, mock, test } from "bun:test";
import type {
  DocumentSummary,
  LocalProjectionSnapshot,
  LocalProjectionView,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { fingerprintDocumentFolders } from "../../../../test/helpers/documentFolders";
import { useExplorerViewProjectionSync } from "./useExplorerViewProjectionSync";

afterEach(() => cleanup());

function createSummary(
  id: string,
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    containerId: "contacts",
    documentId: `${id}-doc`,
    documentKind: "note",
    id,
    title: id,
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

// A fake projection view whose snapshot can be swapped between "sync ticks". Each
// swap invokes the subscriber exactly once, mirroring how the real view fires on
// every reconciled delta during bootstrap. `setActiveContainer` calls are recorded
// so the active-pointer wiring can be asserted.
function createFakeView(
  initialSummariesByContainerId: ReadonlyMap<
    string,
    ReadonlyArray<DocumentSummary>
  >,
): {
  view: LocalProjectionView;
  emit: (next: ReadonlyMap<string, ReadonlyArray<DocumentSummary>>) => void;
  publish: (change: Partial<LocalProjectionSnapshot>) => void;
  activeContainerCalls: Array<string | null>;
} {
  const read = (
    summaries: ReadonlyMap<string, ReadonlyArray<DocumentSummary>>,
  ) => ({
    documentFolders: fingerprintDocumentFolders(summaries),
    documentSummariesByContainerId: summaries,
  });
  let snapshot: LocalProjectionSnapshot = {
    containers: [],
    ready: true,
    ...read(initialSummariesByContainerId),
  };
  const listeners = new Set<() => void>();
  const activeContainerCalls: Array<string | null> = [];

  const publish = (change: Partial<LocalProjectionSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const view: LocalProjectionView = {
    getSnapshot: () => snapshot,
    setActiveContainer: (containerId) => {
      activeContainerCalls.push(containerId);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateRuntime: () => {},
  };

  return {
    activeContainerCalls,
    emit: (next) => publish(read(next)),
    publish,
    view,
  };
}

function contactsMap(
  summaries: ReadonlyArray<DocumentSummary>,
): ReadonlyMap<string, ReadonlyArray<DocumentSummary>> {
  return new Map([["contacts", summaries]]);
}

function renderSync(
  view: LocalProjectionView,
  activeContainerId: string | null = "contacts",
) {
  const mergeDocumentSummaries = mock(() => {});
  const onDocumentLinksChanged = mock(() => {});

  const utils = renderHook(
    (props: { view: LocalProjectionView }) =>
      useExplorerViewProjectionSync({
        activeContainerId,
        mergeDocumentSummaries,
        onDocumentLinksChanged,
        view: props.view,
      }),
    { initialProps: { view } },
  );

  return {
    ...utils,
    mergeDocumentSummaries,
    onDocumentLinksChanged,
  };
}

// Content updates during bootstrap must not invalidate stable document links.
test("content-only bootstrap churn bumps the link projection only once", () => {
  const { view, emit } = createFakeView(
    contactsMap([createSummary("you", { title: "You" })]),
  );
  const { onDocumentLinksChanged } = renderSync(view);

  // Mount applies the initial projection: one legitimate bump populates the rows.
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);

  // 20 sync ticks: same membership ([you]), each with a fresh summary object
  // carrying an updated title/sync timestamp — exactly the deltas bootstrap emits.
  act(() => {
    for (let tick = 0; tick < 20; tick++) {
      emit(
        contactsMap([
          createSummary("you", {
            title: `You (sync ${tick})`,
            updatedAt: `2026-06-01T00:00:${String(tick).padStart(2, "0")}.000Z`,
          }),
        ]),
      );
    }
  });

  // Pre-fix this was 21 (one per tick + mount). The membership gate holds it at 1.
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);
});

test("an empty bootstrap apply preserves the initial population bump", () => {
  const { view, emit } = createFakeView(new Map());
  const { onDocumentLinksChanged } = renderSync(view);

  expect(onDocumentLinksChanged).not.toHaveBeenCalled();

  act(() => {
    emit(contactsMap([createSummary("you")]));
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);

  act(() => {
    emit(contactsMap([createSummary("you", { title: "You (synced)" })]));
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);
});

test("membership changes each bump the link projection exactly once", () => {
  const { view, emit } = createFakeView(contactsMap([createSummary("you")]));
  const { onDocumentLinksChanged } = renderSync(view);
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);

  // Discover a teammate contact: membership grew, so one destructive refresh.
  act(() => {
    emit(contactsMap([createSummary("you"), createSummary("teammate")]));
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(2);

  // A content-only tick in between must not bump.
  act(() => {
    emit(
      contactsMap([
        createSummary("you", { title: "You edited" }),
        createSummary("teammate"),
      ]),
    );
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(2);

  // Remove the teammate again: membership shrank, one more refresh.
  act(() => {
    emit(contactsMap([createSummary("you")]));
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(3);
});

// The regression this locks: the SDK view's summaries cache materializes a
// container lazily when it first becomes active. Selecting the "You" contact made
// the Contacts container active, so its key appeared in the projection for the
// first time — but no document changed containers. Bumping the DESTRUCTIVE link
// projection on that additive key blanked every expanded container (Contacts
// collapsed, Trash bounced up/down). An additive container key must NOT bump; a
// real change to an already-present container still must.
test("a container key appearing for the first time does not bump", () => {
  const { view, emit } = createFakeView(contactsMap([createSummary("you")]));
  const { onDocumentLinksChanged } = renderSync(view);
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1); // mount

  // A second container materializes for the first time (active-container switch) —
  // additive key only, no existing container changed.
  act(() => {
    emit(
      new Map([
        ["contacts", [createSummary("you")]],
        ["trash", [createSummary("old", { containerId: "trash" })]],
      ]),
    );
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);

  // A real change to the already-present Contacts container still bumps.
  act(() => {
    emit(
      new Map([
        ["contacts", [createSummary("you"), createSummary("teammate")]],
        ["trash", [createSummary("old", { containerId: "trash" })]],
      ]),
    );
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(2);
});

test("reordering the same members does not bump the link projection", () => {
  const { view, emit } = createFakeView(
    contactsMap([createSummary("you"), createSummary("teammate")]),
  );
  const { onDocumentLinksChanged } = renderSync(view);
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);

  act(() => {
    emit(contactsMap([createSummary("teammate"), createSummary("you")]));
  });
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);
});

// The item windows also show sync badges, and rows of containers that are open
// in the sidebar without being active. Each merge has the windows read again.
test("a change that leaves the active rows alone still has the windows read again", () => {
  const rows = [createSummary("you")];
  const { view, emit, publish } = createFakeView(contactsMap(rows));
  const { mergeDocumentSummaries, onDocumentLinksChanged } = renderSync(view);
  expect(mergeDocumentSummaries).toHaveBeenCalledTimes(1);

  act(() =>
    emit(
      new Map([
        ["contacts", rows],
        ["notes", [createSummary("a")]],
      ]),
    ),
  );
  expect(mergeDocumentSummaries).toHaveBeenCalledTimes(2);
  act(() =>
    publish({ documentFolders: new Map(view.getSnapshot().documentFolders) }),
  );
  expect(mergeDocumentSummaries).toHaveBeenCalledTimes(3);
  act(() => publish({ containers: [] }));
  expect(mergeDocumentSummaries).toHaveBeenCalledTimes(4);
  act(() =>
    publish({ containerDigest: "a folder has one more change queued" }),
  );
  expect(mergeDocumentSummaries).toHaveBeenCalledTimes(5);
  // Nothing new.
  act(() => publish({}));
  expect(mergeDocumentSummaries).toHaveBeenCalledTimes(5);
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);
});

test("a new view rotation re-bumps once and re-points the active container", () => {
  const first = createFakeView(contactsMap([createSummary("you")]));
  const rendered = renderSync(first.view);
  expect(rendered.onDocumentLinksChanged).toHaveBeenCalledTimes(1);
  expect(first.activeContainerCalls).toEqual(["contacts"]);

  // Rotating to a new view (a domain-scope change) must reset the membership
  // tracking so the new scope re-signatures from scratch — even when the new view
  // happens to expose the same membership as the old one.
  const second = createFakeView(contactsMap([createSummary("you")]));
  act(() => {
    rendered.rerender({ view: second.view });
  });
  expect(rendered.onDocumentLinksChanged).toHaveBeenCalledTimes(2);
  expect(second.activeContainerCalls).toEqual(["contacts"]);

  // ...and content-only churn on the rotated view is gated exactly as before.
  act(() => {
    second.emit(contactsMap([createSummary("you", { title: "You (synced)" })]));
  });
  expect(rendered.onDocumentLinksChanged).toHaveBeenCalledTimes(2);
});

test("callback rotation does not re-bump an unchanged projection", () => {
  const { view } = createFakeView(contactsMap([createSummary("you")]));
  const onDocumentLinksChanged = mock(() => {});
  const firstMerge = mock(() => {});
  const secondMerge = mock(() => {});
  const rendered = renderHook(
    (props: { mergeDocumentSummaries: typeof firstMerge }) =>
      useExplorerViewProjectionSync({
        activeContainerId: "contacts",
        mergeDocumentSummaries: props.mergeDocumentSummaries,
        onDocumentLinksChanged,
        view,
      }),
    { initialProps: { mergeDocumentSummaries: firstMerge } },
  );

  expect(firstMerge).toHaveBeenCalledTimes(1);
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);

  act(() => {
    rendered.rerender({ mergeDocumentSummaries: secondMerge });
  });

  // The same view and rows were already applied: neither is re-merged, and the
  // unchanged membership must not invalidate document links.
  expect(secondMerge).not.toHaveBeenCalled();
  expect(onDocumentLinksChanged).toHaveBeenCalledTimes(1);
});
