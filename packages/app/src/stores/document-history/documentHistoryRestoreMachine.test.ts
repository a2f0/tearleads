import { expect, test } from "bun:test";
import {
  IDLE_DOCUMENT_HISTORY_RESTORE,
  transitionDocumentHistoryRestore,
} from "./documentHistoryRestoreMachine";

// Exhaustive restore transition coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_history.rs`). This test checks adapter round-trips and idle singleton.
test("documentHistoryRestoreMachine adapter round-trips outcomes and returns IDLE singleton", () => {
  const confirming = transitionDocumentHistoryRestore(
    IDLE_DOCUMENT_HISTORY_RESTORE,
    { index: 3, type: "requested", versionTime: "noon" },
  );
  const restoring = transitionDocumentHistoryRestore(confirming, {
    run: 1,
    type: "confirmed",
  });
  expect(
    transitionDocumentHistoryRestore(restoring, {
      restored: true,
      run: 1,
      type: "finished",
    }),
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
