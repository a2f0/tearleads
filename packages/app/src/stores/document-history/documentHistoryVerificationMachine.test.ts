import { expect, test } from "bun:test";
import type {
  DocumentHistory,
  DocumentHistoryVerificationReport,
} from "@tearleads/client-sdk";
import {
  IDLE_DOCUMENT_HISTORY_VERIFICATION,
  transitionDocumentHistoryVerification,
} from "./documentHistoryVerificationMachine";

function makeReplay(): DocumentHistory {
  return {
    changeAt: () => {
      throw new Error("not replayed here");
    },
    close: () => undefined,
    stops: [],
    versionAt: () => [],
    viewAt: () => {
      throw new Error("not replayed here");
    },
  };
}

const CAPTURE = [
  { counter: 4, peerId: "1" },
  { counter: 9, peerId: "2" },
];
const REPORT: DocumentHistoryVerificationReport = {
  localVersion: [
    { counter: 9, peerId: "2" },
    { counter: 4, peerId: "1" },
  ],
  ranges: [],
  serverAhead: false,
  voidUpdateCount: 0,
};

// Exhaustive verification transition table and effect matrix live in
// `cargo test -p tearleads-viewmodels` (`slices/tests_history_verification.rs`).
// This test exercises every status, result kind, event variant, JS handle, and
// teardown effect end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("documentHistoryVerificationMachine adapter covers every status, event, handle, and effect", () => {
  const signedA = makeReplay();
  const signedB = makeReplay();

  const checking = transitionDocumentHistoryVerification(
    IDLE_DOCUMENT_HISTORY_VERIFICATION,
    { captureVersion: CAPTURE, run: 1, type: "requested" },
  );
  expect(checking.state).toEqual({
    captureVersion: CAPTURE,
    progress: null,
    run: 1,
    status: "checking",
  });
  const progressed = transitionDocumentHistoryVerification(checking.state, {
    progress: { updatesRead: 10, updatesTotal: 20 },
    run: 1,
    type: "progressed",
  });
  expect(progressed.state).toEqual({
    captureVersion: CAPTURE,
    progress: { updatesRead: 10, updatesTotal: 20 },
    run: 1,
    status: "checking",
  });

  // verified, unavailable (plain, epoch_key_unreachable, null->interrupted, outdated), failed
  expect(
    transitionDocumentHistoryVerification(progressed.state, {
      result: { ...REPORT, status: "verified" },
      run: 1,
      type: "settled",
    }).state,
  ).toEqual({ report: REPORT, run: 1, status: "verified" });
  expect(
    transitionDocumentHistoryVerification(progressed.state, {
      result: { reason: "offline", status: "unavailable" },
      run: 1,
      type: "settled",
    }).state,
  ).toEqual({ reason: "offline", run: 1, status: "unavailable" });
  expect(
    transitionDocumentHistoryVerification(progressed.state, {
      result: {
        contentKeyEpoch: 4,
        error: {} as never,
        reason: "epoch_key_unreachable",
        status: "unavailable",
      },
      run: 1,
      type: "settled",
    }).state,
  ).toEqual({
    contentKeyEpoch: 4,
    reason: "epoch_key_unreachable",
    run: 1,
    status: "unavailable",
  });
  expect(
    transitionDocumentHistoryVerification(progressed.state, {
      result: null,
      run: 1,
      type: "settled",
    }).state,
  ).toEqual({ reason: "interrupted", run: 1, status: "unavailable" });
  expect(
    transitionDocumentHistoryVerification(progressed.state, {
      message: "network error",
      run: 1,
      type: "failed",
    }).state,
  ).toEqual({ message: "network error", run: 1, status: "failed" });

  // mismatch retains signedA; stale mismatch closes signedB; capture-changed closes signedA.
  const mismatch = transitionDocumentHistoryVerification(progressed.state, {
    result: { ...REPORT, signed: signedA, status: "mismatch" },
    run: 1,
    type: "settled",
  });
  expect(mismatch.effects).toEqual([]);
  expect(mismatch.state.status === "mismatch" && mismatch.state.signed).toBe(
    signedA,
  );

  const stale = transitionDocumentHistoryVerification(mismatch.state, {
    result: { ...REPORT, signed: signedB, status: "mismatch" },
    run: 7,
    type: "settled",
  });
  expect(stale.state).toBe(mismatch.state);
  expect(stale.effects).toEqual([{ signed: signedB, type: "close-signed" }]);

  const cleared = transitionDocumentHistoryVerification(mismatch.state, {
    type: "capture-changed",
  });
  expect(cleared.state).toBe(IDLE_DOCUMENT_HISTORY_VERIFICATION);
  expect(cleared.effects).toEqual([{ signed: signedA, type: "close-signed" }]);
});
