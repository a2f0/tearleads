import { describe, expect, test } from "bun:test";
import type { LocalSyncNotice, RecoveryFolder } from "@tearleads/client-sdk";
import {
  INITIAL_RECOVERY_DISCARD_STATE,
  INITIAL_RECOVERY_SNAPSHOT_STATE,
  type RecoveryDiscardEvent,
  type RecoveryDiscardState,
  type RecoverySnapshotEvent,
  type RecoverySnapshotState,
  transitionRecoveryDiscard,
  transitionRecoverySnapshot,
} from "./recoveryFoldersMachine";

const FOLDER_A: RecoveryFolder = {
  containerId: "folder-a",
  hasStructuralIntent: true,
  icon: null,
  name: "Folder A",
  organizationId: "org-1",
  pendingUpdateCount: 2,
  revision: "rev-1",
};

const FOLDER_B: RecoveryFolder = {
  ...FOLDER_A,
  containerId: "folder-b",
  name: "Folder B",
  revision: "rev-2",
};

const NOTICE_A: LocalSyncNotice = {
  createdAt: "2026-07-17T12:00:00.000Z",
  id: "notice-a",
  kind: "container_move_reverted",
  message: "",
  objectId: "folder-a",
  organizationId: "org-1",
  refusalCode: "destination_deleted",
};

describe("transitionRecoveryDiscard", () => {
  const confirmingA: RecoveryDiscardState = {
    folder: FOLDER_A,
    status: "confirming",
  };
  const discardingA1: RecoveryDiscardState = {
    folder: FOLDER_A,
    requestId: 1,
    status: "discarding",
  };

  test.each([
    [
      "idle + open -> confirming",
      INITIAL_RECOVERY_DISCARD_STATE,
      { folder: FOLDER_A, type: "open" },
      confirmingA,
    ],
    [
      "idle + cancel -> ignored",
      INITIAL_RECOVERY_DISCARD_STATE,
      { type: "cancel" },
      INITIAL_RECOVERY_DISCARD_STATE,
    ],
    [
      "idle + start -> ignored (cannot enter discarding without confirm)",
      INITIAL_RECOVERY_DISCARD_STATE,
      { requestId: 1, type: "start" },
      INITIAL_RECOVERY_DISCARD_STATE,
    ],
    [
      "idle + succeed -> ignored",
      INITIAL_RECOVERY_DISCARD_STATE,
      { requestId: 1, type: "succeed" },
      INITIAL_RECOVERY_DISCARD_STATE,
    ],
    [
      "idle + fail -> ignored",
      INITIAL_RECOVERY_DISCARD_STATE,
      { requestId: 1, type: "fail" },
      INITIAL_RECOVERY_DISCARD_STATE,
    ],
    [
      "confirming + open(other) -> replaces target",
      confirmingA,
      { folder: FOLDER_B, type: "open" },
      { folder: FOLDER_B, status: "confirming" },
    ],
    [
      "confirming + cancel -> idle",
      confirmingA,
      { type: "cancel" },
      INITIAL_RECOVERY_DISCARD_STATE,
    ],
    [
      "confirming + start -> discarding",
      confirmingA,
      { requestId: 1, type: "start" },
      discardingA1,
    ],
    [
      "confirming + succeed -> ignored",
      confirmingA,
      { requestId: 1, type: "succeed" },
      confirmingA,
    ],
    [
      "confirming + fail -> ignored",
      confirmingA,
      { requestId: 1, type: "fail" },
      confirmingA,
    ],
    [
      "discarding + open -> ignored while in flight",
      discardingA1,
      { folder: FOLDER_B, type: "open" },
      discardingA1,
    ],
    [
      "discarding + cancel -> ignored while in flight",
      discardingA1,
      { type: "cancel" },
      discardingA1,
    ],
    [
      "discarding + duplicate start -> ignored",
      discardingA1,
      { requestId: 2, type: "start" },
      discardingA1,
    ],
    [
      "discarding + stale succeed -> ignored",
      discardingA1,
      { requestId: 99, type: "succeed" },
      discardingA1,
    ],
    [
      "discarding + current succeed -> idle",
      discardingA1,
      { requestId: 1, type: "succeed" },
      INITIAL_RECOVERY_DISCARD_STATE,
    ],
    [
      "discarding + stale fail -> ignored",
      discardingA1,
      { requestId: 99, type: "fail" },
      discardingA1,
    ],
    [
      "discarding + current fail -> confirming (preserves dialog)",
      discardingA1,
      { requestId: 1, type: "fail" },
      confirmingA,
    ],
    [
      "discarding + reset -> idle",
      discardingA1,
      { type: "reset" },
      INITIAL_RECOVERY_DISCARD_STATE,
    ],
  ] as ReadonlyArray<
    readonly [
      string,
      RecoveryDiscardState,
      RecoveryDiscardEvent,
      RecoveryDiscardState,
    ]
  >)("%s", (_label, state, event, expected) => {
    expect(transitionRecoveryDiscard(state, event)).toEqual(expected);
  });

  test("a stale discard settling after reset and a newer open/start cannot disturb the new request", () => {
    const events: RecoveryDiscardEvent[] = [
      { folder: FOLDER_A, type: "open" },
      { requestId: 1, type: "start" },
      { type: "reset" },
      { folder: FOLDER_B, type: "open" },
      { requestId: 2, type: "start" },
      { requestId: 1, type: "succeed" },
      { requestId: 1, type: "fail" },
    ];
    expect(
      events.reduce(transitionRecoveryDiscard, INITIAL_RECOVERY_DISCARD_STATE),
    ).toEqual({
      folder: FOLDER_B,
      requestId: 2,
      status: "discarding",
    });
  });
});

describe("transitionRecoverySnapshot", () => {
  const loading1: RecoverySnapshotState = {
    folders: [],
    loadError: null,
    notices: [],
    pendingMoveIds: new Set(),
    requestId: 1,
    status: "loading",
  };
  const readyWithA: RecoverySnapshotState = {
    folders: [FOLDER_A],
    loadError: null,
    notices: [NOTICE_A],
    pendingMoveIds: new Set(["move-1"]),
    status: "ready",
  };

  test("transitions idle -> loading -> ready and ignores stale completions", () => {
    const started = transitionRecoverySnapshot(
      INITIAL_RECOVERY_SNAPSHOT_STATE,
      { requestId: 1, type: "start" },
    );
    expect(started).toEqual(loading1);

    const replaced = transitionRecoverySnapshot(started, {
      requestId: 2,
      type: "start",
    });
    expect(replaced.status).toBe("loading");

    // Stale completion for request 1 is ignored.
    const afterStale = transitionRecoverySnapshot(replaced, {
      folders: [FOLDER_B],
      loadError: "stale error",
      requestId: 1,
      type: "complete",
    });
    expect(afterStale).toBe(replaced);

    const ready = transitionRecoverySnapshot(afterStale, {
      folders: [FOLDER_A],
      loadError: null,
      notices: [NOTICE_A],
      pendingMoveIds: new Set(["move-1"]),
      requestId: 2,
      type: "complete",
    });
    expect(ready).toEqual(readyWithA);
  });

  test("preserves prior fulfilled answers when a later partial reload fails", () => {
    const reloading = transitionRecoverySnapshot(readyWithA, {
      requestId: 3,
      type: "start",
    });
    const failed = transitionRecoverySnapshot(reloading, {
      folders: undefined,
      loadError: "The engine refused.",
      notices: [],
      pendingMoveIds: undefined,
      requestId: 3,
      type: "complete",
    });
    expect(failed).toEqual({
      folders: [FOLDER_A],
      loadError: "The engine refused.",
      notices: [],
      pendingMoveIds: new Set(["move-1"]),
      status: "failed",
    });
  });

  test("ignores complete outside loading and supports remove-folder, remove-notice, and reset", () => {
    const events: RecoverySnapshotEvent[] = [
      { folders: [FOLDER_B], loadError: null, requestId: 9, type: "complete" },
      { containerId: "folder-a", type: "remove-folder" },
      { noticeId: "notice-a", type: "remove-notice" },
    ];
    const afterRemovals = events.reduce(transitionRecoverySnapshot, readyWithA);
    expect(afterRemovals).toEqual({
      folders: [],
      loadError: null,
      notices: [],
      pendingMoveIds: new Set(["move-1"]),
      status: "ready",
    });

    expect(
      transitionRecoverySnapshot(afterRemovals, { type: "reset" }),
    ).toEqual(INITIAL_RECOVERY_SNAPSHOT_STATE);
  });

  test("a stale request cannot settle after reset -> start(B) -> complete(A)", () => {
    const events: RecoverySnapshotEvent[] = [
      { requestId: 1, type: "start" },
      { type: "reset" },
      { requestId: 2, type: "start" },
      { folders: [FOLDER_A], loadError: null, requestId: 1, type: "complete" },
    ];
    expect(
      events.reduce(
        transitionRecoverySnapshot,
        INITIAL_RECOVERY_SNAPSHOT_STATE,
      ),
    ).toEqual({
      folders: [],
      loadError: null,
      notices: [],
      pendingMoveIds: new Set(),
      requestId: 2,
      status: "loading",
    });
  });
});
