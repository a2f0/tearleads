import { afterEach, expect, test } from "bun:test";
import type { DomainSyncSnapshot } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { renderOutgoingView } from "../../../../../test/helpers/explorer/outgoingViewFixtures";
import {
  ARCHIVE_NODE,
  CREATED_AT,
  item,
  operation,
} from "../../../../../test/helpers/explorer/syncPanelFixtures";
import { EXPLORER_LABELS } from "../../labels";
import { WriteQueueConfirmDialog } from "./ExplorerWriteQueueConfirmDialog";
import { ExplorerWriteQueueEntryView } from "./ExplorerWriteQueueViews";
import {
  getWriteQueueItemDetail,
  getWriteQueueItemKey,
} from "./writeQueueItems";

afterEach(cleanup);

type EntryViewProps = ComponentProps<typeof ExplorerWriteQueueEntryView>;

function renderEntry(overrides: Partial<EntryViewProps> = {}) {
  const props: EntryViewProps = {
    billingBlockedOrganizationId: null,
    error: null,
    isAuthenticated: true,
    items: [],
    loading: false,
    nodes: [ARCHIVE_NODE],
    online: true,
    organizationNamesById: new Map([["personal-org", "Personal"]]),
    selectedEntryKey: "document::document-local-id",
    snapshot: {
      hasPendingWork: false,
      lanes: [],
      pumpActive: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
    } satisfies DomainSyncSnapshot,
    ...overrides,
  };
  return render(<ExplorerWriteQueueEntryView {...props} />);
}

test("explains why an errored entry is stuck in its detail view", () => {
  const view = renderEntry({
    items: [
      item({
        operations: [
          operation({
            kind: "update",
            lastAttemptedAt: CREATED_AT,
            lastError: "Manifest write rejected",
          }),
        ],
        status: "error",
      }),
    ],
  });

  expect(
    view.getByText(EXPLORER_LABELS.writeQueueEntryReasonHeading),
  ).toBeTruthy();
  expect(
    view.getByText(
      `${EXPLORER_LABELS.writeQueueEntryReasonErrorPrefix} Manifest write rejected`,
    ),
  ).toBeTruthy();
  expect(
    view.getByText(EXPLORER_LABELS.writeQueueEntryOperationsHeading),
  ).toBeTruthy();
  // The General section names the entry; no header repeats it.
  expect(view.container.querySelector(".mini-app-header")).toBeNull();
  expect(view.getAllByText("Offline note").length).toBeGreaterThan(0);
});

test.each([
  [{ isFolder: false, name: "Budget", others: 0 }, '"Budget" has left'],
  [
    { isFolder: true, name: "Taxes", others: 3 },
    '"Taxes" and 3 more have left',
  ],
  [{ isFolder: false, name: null, others: 0 }, "a note has left"],
  [{ isFolder: true, name: " ", others: 1 }, "a folder and 1 more have left"],
])("a folder that is kept back says what it waits for: %o", (leaver, text) => {
  const moved = item({
    objectKind: "container",
    operations: [operation({ kind: "move", leaver })],
  });
  const view = renderEntry({
    items: [moved],
    selectedEntryKey: getWriteQueueItemKey(moved),
  });
  const reason = getWriteQueueItemDetail(moved) ?? "";
  expect(reason).toStartWith(`Waiting until ${text} this folder, `);
  expect(view.getByText(reason)).toBeTruthy();
  expect(
    view.queryByText(EXPLORER_LABELS.writeQueueEntryReasonQueued),
  ).toBeNull();
});

test("a write that is simply tried again says how the last try ended", () => {
  const lastTry = { lastAttemptedAt: CREATED_AT, lastTryError: "HTTP 500" };
  const view = renderEntry({
    items: [
      item({
        operations: [
          operation({ kind: "create", ...lastTry }),
          operation({ kind: "attachment", ...lastTry }),
        ],
      }),
    ],
  });
  expect(
    view.getByText(
      `${EXPLORER_LABELS.writeQueueEntryReasonErrorPrefix} HTTP 500`,
    ),
  ).toBeTruthy();
  expect(view.getAllByText("HTTP 500")).toHaveLength(2);
  expect(
    view.getAllByText(EXPLORER_LABELS.writeQueueEntryLastAttemptRow),
  ).toHaveLength(2);
  // Nothing was refused.
  expect(view.queryByText(EXPLORER_LABELS.writeQueueErrorStatus)).toBeNull();
});

function countRows(label: string, write: Parameters<typeof operation>[0]) {
  const view = renderEntry({
    items: [item({ operations: [operation(write)] })],
  });
  const rows = view.queryAllByText(label);
  view.unmount();
  return rows.length;
}

test("an operation shows its last attempt only after there was one", () => {
  const label = EXPLORER_LABELS.writeQueueEntryLastAttemptRow;
  expect(countRows(label, { lastAttemptedAt: null })).toBe(0);
  expect(countRows(label, { lastAttemptedAt: CREATED_AT })).toBe(1);
});

test("an operation shows the time of a change only if there is one", () => {
  // The entry itself always has that line.
  const label = EXPLORER_LABELS.writeQueueEntryUpdatedRow;
  expect(countRows(label, { updatedAt: null })).toBe(1);
  expect(countRows(label, { updatedAt: CREATED_AT })).toBe(2);
});

test("a file does not claim to have had no error", () => {
  const view = renderEntry({
    items: [
      item({
        operations: [
          operation({ kind: "attachment" }),
          operation({ kind: "update" }),
        ],
      }),
    ],
  });
  expect(
    view.getAllByText(EXPLORER_LABELS.writeQueueEntryLastErrorRow),
  ).toHaveLength(1);
});

test("reports an entry that has left the queue", () => {
  const view = renderEntry();

  expect(view.getByText(EXPLORER_LABELS.writeQueueEntryNotQueued)).toBeTruthy();
});

test("waits for the entry while the queue first loads", () => {
  const view = renderEntry({ loading: true });

  expect(view.getByText(EXPLORER_LABELS.writeQueueLoading)).toBeTruthy();
  expect(view.queryByText(EXPLORER_LABELS.writeQueueEntryNotQueued)).toBeNull();
});

test("surfaces a read failure instead of claiming the entry finished", () => {
  const view = renderEntry({ error: "Local database schema is obsolete" });

  expect(view.getByText(EXPLORER_LABELS.writeQueueFailedToLoad)).toBeTruthy();
  expect(view.getByRole("alert")).toBeTruthy();
  expect(view.queryByText(EXPLORER_LABELS.writeQueueEntryNotQueued)).toBeNull();
});

test.each([
  [
    "awaiting_parent_listing",
    "waiting",
    EXPLORER_LABELS.writeQueueEntryReasonAwaitingParentListing,
  ],
  ["slot_taken", "waiting", EXPLORER_LABELS.writeQueueEntryReasonSlotTaken],
  [
    "path_too_deep",
    "limit-exceeded",
    EXPLORER_LABELS.writeQueueEntryReasonPathTooDeep,
  ],
] as const)(
  "explains why a blocked create is held (%s)",
  (refusalCode, category, expectedText) => {
    const view = renderEntry({
      items: [
        item({
          category,
          localId: "contacts-local",
          name: "Contacts",
          objectKind: "container",
          operations: [
            operation({
              category,
              kind: "create",
              refusalCode,
              status: "blocked",
            }),
          ],
          primaryRefusalCode: refusalCode,
          status: "blocked",
        }),
      ],
      selectedEntryKey: "container::contacts-local",
    });

    expect(view.getAllByText(expectedText).length).toBeGreaterThan(0);
    expect(
      view.getByText(EXPLORER_LABELS.writeQueueEntryBlockedReasonRow),
    ).toBeTruthy();
  },
);

test("write queue discard dialog focuses cancel, closes on Escape, and restores focus", () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();

  try {
    let cancelCount = 0;
    const view = render(
      <WriteQueueConfirmDialog
        mode="local-edits"
        name="Offline note"
        onCancel={() => {
          cancelCount += 1;
        }}
        onConfirm={() => undefined}
      />,
    );

    expect(document.activeElement).toBe(
      view.getByRole("button", { name: "Cancel" }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(cancelCount).toBe(1);

    view.unmount();
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});

test("entry detail exposes direct recovery actions matching typed refusal capabilities", () => {
  const invoked: string[] = [];
  const actions = {
    cancelMove: () => invoked.push("cancel-move"),
    canDiscardRecoveryObjects: true,
    openBilling: () => invoked.push("billing"),
    openCopyDocumentModal: () => invoked.push("save-copy"),
    openDocument: () => invoked.push("open-doc"),
    openTwoFactor: () => invoked.push("2fa"),
    requestDiscard: (_entry: unknown, mode: string) =>
      invoked.push(`discard:${mode}`),
    retryPendingWrites: () => invoked.push("retry"),
  };

  const view = renderEntry({
    actions,
    billingBlockedOrganizationIds: new Set(["personal-org"]),
    items: [
      item({
        operations: [
          operation({
            category: "waiting",
            kind: "update",
            refusalCode: "two_factor_required",
            status: "blocked",
          }),
          operation({
            category: "access-lost",
            kind: "move",
            refusalCode: "move_access_denied",
            status: "blocked",
            targetContainerId: ARCHIVE_NODE.id,
          }),
        ],
        primaryRefusalCode: "two_factor_required",
        status: "error",
      }),
    ],
  });

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueEnableTwoFactorAction,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueOpenBillingAction,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueCancelMoveAction,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueSaveCopyAction,
    }),
  );

  expect(invoked).toEqual(["2fa", "billing", "cancel-move", "save-copy"]);

  cleanup();
  const purgedView = renderEntry({
    actions,
    items: [
      item({
        containerId: null,
        operations: [
          operation({
            category: "lifecycle",
            kind: "update",
            refusalCode: "remotely_purged",
            status: "blocked",
          }),
        ],
        primaryRefusalCode: "remotely_purged",
        status: "error",
      }),
    ],
  });
  expect(
    purgedView.queryByRole("button", {
      name: EXPLORER_LABELS.writeQueueRetryAction,
    }),
  ).toBeNull();
  expect(
    purgedView.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueOpenInRecoveryAction,
    }),
  ).toBeTruthy();
  expect(
    purgedView.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueDiscardLocalCopyAction,
    }),
  ).toBeTruthy();

  cleanup();
  const withoutRecoveryHandlers = renderEntry({
    actions: { ...actions, canDiscardRecoveryObjects: false },
    items: [
      item({
        containerId: null,
        primaryRefusalCode: "remotely_purged",
        status: "error",
      }),
    ],
  });
  expect(
    withoutRecoveryHandlers.queryByRole("button", {
      name: EXPLORER_LABELS.writeQueueDiscardLocalCopyAction,
    }),
  ).toBeNull();
});

test.each([
  [
    "path_too_deep",
    EXPLORER_LABELS.writeQueueEntryReasonPathTooDeep,
    "the destination exceeds maximum folder nesting depth",
  ],
  [
    "carried_rekey_limit_reached",
    "This folder reached its limit for folders that contain shared folders. Cancel the move, or move this folder to the top level instead.",
    "moving this folder exceeds the maximum descendant rekey limit",
  ],
] as const)(
  "hides Retry sync and shows plain-English guidance in Outgoing and Entry Detail for %s",
  (refusalCode, expectedAdvice, lastError) => {
    const moveItem = item({
      category: "limit-exceeded",
      localId: "limited-folder",
      name: "Shared tree",
      objectKind: "container",
      operations: [
        operation({
          category: "limit-exceeded",
          kind: "move",
          lastError,
          refusalCode,
          status: "blocked",
          targetContainerId: ARCHIVE_NODE.id,
        }),
      ],
      primaryRefusalCode: refusalCode,
      remoteId: "limited-folder",
      status: "blocked",
    });

    const outgoing = renderOutgoingView({
      recoveryActions: {
        cancelContainerMove: async () => true,
        cancelDocumentMove: async () => true,
        confirmHeldPlace: async () => true,
        copyDocument: async () => null,
        discardBlockedContainerCreate: async () => true,
        discardDocumentEdits: async () => true,
        discardLocalDocument: async () => true,
        openBillingSettings: () => undefined,
        openRecovery: () => undefined,
        openTwoFactorSettings: () => undefined,
        retryDocumentSync: async () => undefined,
      },
      writes: [moveItem],
    });
    expect(outgoing.container.textContent).toContain(expectedAdvice);
    fireEvent.click(
      outgoing.getByRole("button", {
        name: `${EXPLORER_LABELS.writeQueueRowActionsLabel}: Shared tree`,
      }),
    );
    expect(
      outgoing.queryByRole("button", {
        name: EXPLORER_LABELS.writeQueueRetryAction,
      }),
    ).toBeNull();
    expect(
      outgoing.getByRole("button", {
        name: EXPLORER_LABELS.writeQueueCancelMoveAction,
      }),
    ).toBeTruthy();

    cleanup();
    const detail = renderEntry({
      actions: {
        cancelMove: () => undefined,
        retryPendingWrites: () => undefined,
      },
      items: [moveItem],
      selectedEntryKey: "container::limited-folder",
    });
    expect(detail.getAllByText(expectedAdvice).length).toBeGreaterThan(0);
    expect(
      detail.queryByRole("button", {
        name: EXPLORER_LABELS.writeQueueRetryAction,
      }),
    ).toBeNull();
    expect(
      detail.getByRole("button", {
        name: EXPLORER_LABELS.writeQueueCancelMoveAction,
      }),
    ).toBeTruthy();
  },
);

test("a stored error is the reason, before a try that is simply repeated", () => {
  const view = renderEntry({
    items: [
      item({
        operations: [
          operation({ kind: "create", lastTryError: "HTTP 500" }),
          operation({ kind: "update", lastError: "Manifest write rejected" }),
        ],
      }),
    ],
  });
  expect(
    view.getByText(
      `${EXPLORER_LABELS.writeQueueEntryReasonErrorPrefix} Manifest write rejected`,
    ),
  ).toBeTruthy();
});
