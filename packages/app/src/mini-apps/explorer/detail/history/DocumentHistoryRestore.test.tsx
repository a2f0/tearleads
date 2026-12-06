import { afterEach, expect, test } from "bun:test";
import type {
  DocumentHistoryView,
  DocumentRestoreOptions,
  DocumentSnapshot,
  DocumentStore,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import {
  DocumentContext,
  DocumentReadOnlyContext,
  DocumentWriteScopeContext,
} from "../../../../stores/documents/DocumentsProvider";
import { EXPLORER_LABELS } from "../../labels";
import { DocumentHistoryRestore } from "./DocumentHistoryRestore";

afterEach(cleanup);

const VIEW: DocumentHistoryView = {
  attachments: [],
  documentKind: "note",
  fieldValidationIssues: [],
  rows: [],
  structuredFields: {},
  text: "an earlier version",
  title: "an earlier version",
};

const SNAPSHOT: DocumentSnapshot = {
  attachments: [],
  attachmentStatusBySlotId: {},
  attachmentStorageKeyBySlotId: {},
  canAttach: true,
  canWrite: true,
  currentAuthorId: "user-1",
  documentId: "remote-1",
  documentKind: "note",
  effectiveAccessLevel: "admin",
  fieldValidationIssues: [],
  icon: null,
  ready: true,
  rows: [],
  structuredFields: {},
  syncing: false,
  text: "the current version",
  title: "the current version",
};

/** A live document whose restore stays queued until the test settles it. */
function liveDocument(snapshot: DocumentSnapshot = SNAPSHOT) {
  const calls: Array<{
    content: unknown;
    guard: DocumentRestoreOptions | undefined;
    settle: (restored: boolean) => void;
  }> = [];
  const store = {
    getSnapshot: () => snapshot,
    restoreContent: (content: unknown, guard?: DocumentRestoreOptions) =>
      new Promise<boolean>((settle) => {
        calls.push({ content, guard, settle });
      }),
    subscribe: () => () => undefined,
  } as unknown as DocumentStore;
  return { calls, store };
}

function mount(
  store: DocumentStore,
  options: {
    isLatest?: boolean;
    onRequested?: () => void;
    onRestored?: () => void;
  } = {},
) {
  const scope = { current: {} as object };
  const element = (
    readOnly: boolean,
    index = 2,
    versionTime: string | null = "Jan 1, 2030, 12:00:00 PM",
  ) => (
    <DocumentContext.Provider value={store}>
      <DocumentWriteScopeContext.Provider value={scope.current}>
        <DocumentReadOnlyContext.Provider value={readOnly}>
          <DocumentHistoryRestore
            index={index}
            isLatest={options.isLatest ?? false}
            onRequested={options.onRequested ?? (() => undefined)}
            onRestored={options.onRestored ?? (() => undefined)}
            versionTime={versionTime}
            view={VIEW}
          />
        </DocumentReadOnlyContext.Provider>
      </DocumentWriteScopeContext.Provider>
    </DocumentContext.Provider>
  );
  const view = render(element(false));
  return {
    ...view,
    /**
     * Re-render, optionally read-only, at another stop, under a new scope, or
     * with the version's time shown differently.
     */
    update: (
      next: {
        index?: number;
        newScope?: boolean;
        readOnly?: boolean;
        versionTime?: string | null;
      } = {},
    ) => {
      if (next.newScope) scope.current = {};
      view.rerender(
        element(next.readOnly ?? false, next.index, next.versionTime),
      );
    },
  };
}

async function confirmRestore(view: ReturnType<typeof mount>) {
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentHistoryRestoreAction,
    }),
  );
  fireEvent.click(
    await view.findByRole("button", {
      name: EXPLORER_LABELS.documentHistoryRestoreConfirm,
    }),
  );
}

test("a confirmed restore writes the version on screen and reports it", async () => {
  const live = liveDocument();
  let restored = 0;
  const view = mount(live.store, {
    onRestored: () => {
      restored += 1;
    },
  });

  await confirmRestore(view);
  expect(live.calls).toHaveLength(1);
  expect(live.calls[0]?.content).toBe(VIEW);
  expect(live.calls[0]?.guard?.stillCurrent?.()).toBe(true);
  expect(view.queryByRole("dialog")).toBeNull();

  await act(async () => live.calls[0]?.settle(true));
  expect(restored).toBe(1);
});

test("asking to restore tells the host to hold the timeline before confirming", async () => {
  const live = liveDocument();
  const order: string[] = [];
  const view = mount(live.store, { onRequested: () => order.push("held") });

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentHistoryRestoreAction,
    }),
  );
  await view.findByRole("dialog", {
    name: EXPLORER_LABELS.documentHistoryRestoreTitle,
  });

  // During playback the next tick would otherwise move to another stop and
  // dismiss this confirmation.
  expect(order).toEqual(["held"]);
  expect(live.calls).toHaveLength(0);
});

test("nothing is written until the restore is confirmed, and cancelling abandons it", async () => {
  const live = liveDocument();
  const view = mount(live.store);

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentHistoryRestoreAction,
    }),
  );
  await view.findByRole("dialog", {
    name: EXPLORER_LABELS.documentHistoryRestoreTitle,
  });
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentHistoryRestoreCancel,
    }),
  );

  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(live.calls).toHaveLength(0);
});

test("the confirmation takes focus, closes on Escape, and gives focus back", async () => {
  const live = liveDocument();
  const view = mount(live.store);
  const trigger = view.getByRole("button", {
    name: EXPLORER_LABELS.documentHistoryRestoreAction,
  });
  trigger.focus();
  fireEvent.click(trigger);

  const cancel = await view.findByRole("button", {
    name: EXPLORER_LABELS.documentHistoryRestoreCancel,
  });
  // Focus starts on the safe choice, not on Restore.
  expect(document.activeElement).toBe(cancel);

  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(trigger);
  expect(live.calls).toHaveLength(0);
});

test("the restore is not offered on the newest stop or a document that cannot be written", () => {
  const newest = mount(liveDocument().store, { isLatest: true });
  expect(newest.queryByRole("button")).toBeNull();
  newest.unmount();

  const readOnly = mount(liveDocument({ ...SNAPSHOT, canWrite: false }).store);
  expect(readOnly.queryByRole("button")).toBeNull();
  readOnly.unmount();

  const loading = mount(liveDocument({ ...SNAPSHOT, ready: false }).store);
  expect(loading.queryByRole("button")).toBeNull();
});

test("a queued restore is refused once the document turns read-only", async () => {
  const live = liveDocument();
  const view = mount(live.store);
  await confirmRestore(view);
  const guard = live.calls[0]?.guard;
  expect(guard?.stillCurrent?.()).toBe(true);

  // The document is moved to the Trash while the write waits in the queue.
  // The control stops rendering but stays mounted, so only the guard stops it.
  view.update({ readOnly: true });

  expect(guard?.stillCurrent?.()).toBe(false);
});

test("a queued restore is refused once the write scope changes", async () => {
  const live = liveDocument();
  const view = mount(live.store);
  await confirmRestore(view);
  const guard = live.calls[0]?.guard;
  expect(guard?.stillCurrent?.()).toBe(true);

  // Another database, account, or key set: the confirmation was not for it.
  view.update({ newScope: true });

  expect(guard?.stillCurrent?.()).toBe(false);
});

test("a queued restore is refused once the control is gone, while attachment recovery continues", async () => {
  const live = liveDocument();
  const view = mount(live.store);
  await confirmRestore(view);
  const guard = live.calls[0]?.guard;

  view.unmount();

  expect(guard?.stillCurrent?.()).toBe(false);
  // Once the text restore commits, unmounting the history drawer must not
  // silently abort detached attachment recovery.
  expect(guard?.attachmentStillCurrent?.()).toBe(true);
});

test("attachment recovery stops if the document turns read-only or write scope changes", async () => {
  const liveReadOnly = liveDocument();
  const readOnlyView = mount(liveReadOnly.store);
  await confirmRestore(readOnlyView);
  expect(liveReadOnly.calls[0]?.guard?.attachmentStillCurrent?.()).toBe(true);
  readOnlyView.update({ readOnly: true });
  expect(liveReadOnly.calls[0]?.guard?.attachmentStillCurrent?.()).toBe(false);
  readOnlyView.unmount();

  const liveScope = liveDocument();
  const scopeView = mount(liveScope.store);
  await confirmRestore(scopeView);
  expect(liveScope.calls[0]?.guard?.attachmentStillCurrent?.()).toBe(true);
  scopeView.update({ newScope: true });
  expect(liveScope.calls[0]?.guard?.attachmentStillCurrent?.()).toBe(false);
});

test("partial attachment recovery shows a warning instead of closing as full success", async () => {
  const live = liveDocument();
  let restoredCalls = 0;
  const view = mount(live.store, {
    onRestored: () => {
      restoredCalls += 1;
    },
  });
  await confirmRestore(view);

  await act(async () => {
    live.calls[0]?.guard?.onAttachmentsRestored?.({
      failedCount: 1,
      missingCount: 2,
      recoveredCount: 1,
    });
    live.calls[0]?.settle(true);
  });

  expect(restoredCalls).toBe(0);
  expect(
    view.getByText(EXPLORER_LABELS.documentHistoryRestoreAttachmentsPartial(1)),
  ).toBeTruthy();

  view.update({ index: 1 });
  await waitFor(() =>
    expect(
      view.queryByText(
        EXPLORER_LABELS.documentHistoryRestoreAttachmentsPartial(1),
      ),
    ).toBeNull(),
  );
});

test("a restore that did not persist is reported, and moving on clears it", async () => {
  const live = liveDocument();
  const view = mount(live.store);
  await confirmRestore(view);

  await act(async () => live.calls[0]?.settle(false));
  expect(
    view.getByText(EXPLORER_LABELS.documentHistoryRestoreRefused),
  ).toBeTruthy();

  view.update({ index: 1 });
  await waitFor(() =>
    expect(
      view.queryByText(EXPLORER_LABELS.documentHistoryRestoreRefused),
    ).toBeNull(),
  );
});

test("an open confirmation keeps the time it was asked with", () => {
  const view = mount(liveDocument().store);
  view.update({ versionTime: null });
  const restore = () =>
    fireEvent.click(
      view.getByRole("button", {
        name: EXPLORER_LABELS.documentHistoryRestoreAction,
      }),
    );
  const message = () => view.getByRole("dialog").textContent;

  // Asked before the time was known: it names none, and goes on naming none
  // when the time arrives, rather than change while it is read.
  restore();
  expect(message()).toContain("how they were in this version.");
  view.update({ versionTime: "noon" });
  expect(message()).toContain("how they were in this version.");

  // Asked again, it names the time shown now.
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentHistoryRestoreCancel,
    }),
  );
  restore();
  expect(message()).toContain("how they were at noon.");
  view.update({ versionTime: "one o'clock" });
  expect(message()).toContain("how they were at noon.");
});
