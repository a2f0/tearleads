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
// This test verifies JS handle references (signed replay, report, progress, abort).
test("documentHistoryVerificationMachine adapter preserves signed handle references and teardown effects", () => {
  const signedA = makeReplay();
  const signedB = makeReplay();

  const checking = transitionDocumentHistoryVerification(
    IDLE_DOCUMENT_HISTORY_VERIFICATION,
    { captureVersion: CAPTURE, run: 1, type: "requested" },
  );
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

  const mismatch = transitionDocumentHistoryVerification(progressed.state, {
    result: { ...REPORT, signed: signedA, status: "mismatch" },
    run: 1,
    type: "settled",
  });
  expect(mismatch.effects).toEqual([]);
  expect(mismatch.state.status === "mismatch" && mismatch.state.signed).toBe(
    signedA,
  );

  // Stale mismatch closes the late event's signed handle, never the held one.
  const stale = transitionDocumentHistoryVerification(mismatch.state, {
    result: { ...REPORT, signed: signedB, status: "mismatch" },
    run: 7,
    type: "settled",
  });
  expect(stale.state).toBe(mismatch.state);
  expect(stale.effects).toEqual([{ signed: signedB, type: "close-signed" }]);

  // Capture change closes the held signed handle and returns IDLE singleton.
  const cleared = transitionDocumentHistoryVerification(mismatch.state, {
    type: "capture-changed",
  });
  expect(cleared.state).toBe(IDLE_DOCUMENT_HISTORY_VERIFICATION);
  expect(cleared.effects).toEqual([{ signed: signedA, type: "close-signed" }]);
});
