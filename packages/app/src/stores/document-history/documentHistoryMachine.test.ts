import { expect, test } from "bun:test";
import type {
  DocumentHistory,
  DocumentHistoryChange,
  DocumentHistoryView,
} from "@tearleads/client-sdk";
import {
  INITIAL_DOCUMENT_HISTORY,
  isCurrentDocumentVersion,
  localDocumentHistory,
  type ShownDocumentHistoryStop,
  transitionDocumentHistory,
} from "./documentHistoryMachine";

const EMPTY_CHANGE: DocumentHistoryChange = {
  attachments: { added: [], removed: [], replaced: [] },
  fields: [],
  kindChanged: false,
  rows: { added: [], changed: [], removed: [] },
  text: null,
};

function makeView(text: string): DocumentHistoryView {
  return {
    attachments: [],
    documentKind: "note",
    fieldValidationIssues: [],
    rows: [],
    structuredFields: {},
    text,
    title: text,
  };
}

function makeHistory(stopCount: number): DocumentHistory {
  return {
    changeAt: () => EMPTY_CHANGE,
    close: () => undefined,
    stops: Array.from({ length: stopCount }, (_, index) => ({
      committedAt: index * 1000,
      endCounter: index + 1,
      index,
      peerId: "1",
      startCounter: index,
    })),
    versionAt: () => [],
    viewAt: (index) => makeView(`stop ${index}`),
  };
}

// Exhaustive transport, clamping, playback, and guard coverage lives in
// `cargo test -p tearleads-viewmodels` (`slices/tests_history.rs`).
// This test checks JS handle swapping, shown-stop identity, and TS selectors.
test("documentHistoryMachine adapter preserves DocumentHistory handles, shown stop, and selectors", () => {
  const local = makeHistory(3);
  const signed = makeHistory(5);
  const opening = transitionDocumentHistory(INITIAL_DOCUMENT_HISTORY, {
    run: 1,
    type: "open-started",
  });
  const ready = transitionDocumentHistory(opening, {
    history: local,
    run: 1,
    type: "opened",
  });
  expect(ready.status).toBe("ready");
  if (ready.status !== "ready") throw new Error("expected ready");

  expect(ready.history).toBe(local);
  expect(localDocumentHistory(ready)).toBe(local);
  expect(isCurrentDocumentVersion(ready, 2)).toBe(true);
  expect(isCurrentDocumentVersion(ready, 1)).toBe(false);

  const stop: ShownDocumentHistoryStop = {
    change: EMPTY_CHANGE,
    index: 2,
    view: makeView("stop 2"),
  };
  const withStop = transitionDocumentHistory(ready, {
    history: local,
    stop,
    type: "shown",
  });
  expect(withStop.status === "ready" && withStop.shown).toBe(stop);
  expect(
    transitionDocumentHistory(ready, { history: signed, stop, type: "shown" }),
  ).toBe(ready);

  // Swap to signed replay retains underlying local handle and marks stops non-current.
  const onSigned = transitionDocumentHistory(ready, {
    signed,
    type: "signed-shown",
  });
  expect(onSigned.status === "ready" && onSigned.history).toBe(signed);
  expect(localDocumentHistory(onSigned)).toBe(local);
  if (onSigned.status !== "ready") throw new Error("expected ready");
  expect(isCurrentDocumentVersion(onSigned, 4)).toBe(false);

  const back = transitionDocumentHistory(onSigned, { type: "local-shown" });
  expect(back.status === "ready" && back.history).toBe(local);
  expect(
    localDocumentHistory(
      transitionDocumentHistory(back, { run: 2, type: "open-started" }),
    ),
  ).toBeNull();
});
