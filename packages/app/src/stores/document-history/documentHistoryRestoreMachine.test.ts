import { expect, test } from "bun:test";
import {
  type DocumentHistoryRestoreEvent,
  type DocumentHistoryRestoreState,
  IDLE_DOCUMENT_HISTORY_RESTORE,
  transitionDocumentHistoryRestore,
} from "./documentHistoryRestoreMachine";

/** The state that `events` lead to from idle. */
const after = (...events: DocumentHistoryRestoreEvent[]) =>
  events.reduce<DocumentHistoryRestoreState>(
    (state, event) => transitionDocumentHistoryRestore(state, event),
    IDLE_DOCUMENT_HISTORY_RESTORE,
  );
const requested = (versionTime: string | null) =>
  ({ index: 3, type: "requested", versionTime }) as const;
const RESTORING = [requested("noon"), { run: 1, type: "confirmed" }] as const;
const finished = (restored: boolean, failedAttachments?: number) =>
  ({
    restored,
    run: 1,
    type: "finished",
    ...(failedAttachments === undefined ? {} : { failedAttachments }),
  }) as const;

// Exhaustive restore transition coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_history.rs`). These tests exercise all 5 statuses, all 5 events,
// and nullable versionTime/failedAttachments boundaries end-to-end through Rust.
test.each<[DocumentHistoryRestoreEvent[], DocumentHistoryRestoreState]>([
  [[requested(null)], { index: 3, status: "confirming", versionTime: null }],
  [
    [requested("noon")],
    { index: 3, status: "confirming", versionTime: "noon" },
  ],
  [[...RESTORING], { index: 3, run: 1, status: "restoring" }],
  [[...RESTORING, finished(false)], { status: "refused" }],
  [
    [...RESTORING, finished(true, 2)],
    { failedCount: 2, status: "attachments_partial" },
  ],
])("%j leads to %j", (events, expected) => {
  expect(after(...events)).toEqual(expected);
});

test.each<[DocumentHistoryRestoreEvent[]]>([
  [[requested(null), { type: "cancelled" }]],
  [[...RESTORING, finished(true)]],
  [[...RESTORING, finished(false), { type: "stop-changed" }]],
  [[...RESTORING, finished(true, 2), { type: "stop-changed" }]],
])("%j leads back to idle", (events) => {
  expect(after(...events)).toBe(IDLE_DOCUMENT_HISTORY_RESTORE);
});

test("a restore in flight cannot be cancelled", () => {
  const restoring = after(...RESTORING);
  expect(
    transitionDocumentHistoryRestore(restoring, { type: "cancelled" }),
  ).toBe(restoring);
});
