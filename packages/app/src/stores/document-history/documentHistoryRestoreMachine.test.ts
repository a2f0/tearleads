import { expect, test } from "bun:test";
import {
  IDLE_DOCUMENT_HISTORY_RESTORE,
  transitionDocumentHistoryRestore,
} from "./documentHistoryRestoreMachine";

// Exhaustive restore transition coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_history.rs`). This test exercises all 5 statuses, all 5 events,
// and nullable versionTime/failedAttachments boundaries end-to-end through Rust.
test("documentHistoryRestoreMachine adapter covers every status, event, and nullable field", () => {
  const confirmingNull = transitionDocumentHistoryRestore(
    IDLE_DOCUMENT_HISTORY_RESTORE,
    { index: 1, type: "requested", versionTime: null },
  );
  expect(confirmingNull).toEqual({
    index: 1,
    status: "confirming",
    versionTime: null,
  });
  expect(
    transitionDocumentHistoryRestore(confirmingNull, { type: "cancelled" }),
  ).toBe(IDLE_DOCUMENT_HISTORY_RESTORE);

  const confirming = transitionDocumentHistoryRestore(
    IDLE_DOCUMENT_HISTORY_RESTORE,
    { index: 3, type: "requested", versionTime: "noon" },
  );
  const restoring = transitionDocumentHistoryRestore(confirming, {
    run: 1,
    type: "confirmed",
  });
  expect(restoring).toEqual({ index: 3, run: 1, status: "restoring" });
  expect(
    transitionDocumentHistoryRestore(restoring, {
      restored: true,
      run: 1,
      type: "finished",
    }),
  ).toBe(IDLE_DOCUMENT_HISTORY_RESTORE);

  const refused = transitionDocumentHistoryRestore(restoring, {
    restored: false,
    run: 1,
    type: "finished",
  });
  expect(refused).toEqual({ status: "refused" });
  expect(
    transitionDocumentHistoryRestore(refused, { type: "stop-changed" }),
  ).toBe(IDLE_DOCUMENT_HISTORY_RESTORE);

  const partial = transitionDocumentHistoryRestore(restoring, {
    failedAttachments: 2,
    restored: true,
    run: 1,
    type: "finished",
  });
  expect(partial).toEqual({ failedCount: 2, status: "attachments_partial" });
  expect(
    transitionDocumentHistoryRestore(partial, { type: "stop-changed" }),
  ).toBe(IDLE_DOCUMENT_HISTORY_RESTORE);
  expect(
    transitionDocumentHistoryRestore(restoring, { type: "cancelled" }),
  ).toBe(restoring);
});
