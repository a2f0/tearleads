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
// This test exercises every status, event variant, handle swap, and selector
// end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("documentHistoryMachine adapter covers every status, event, handle swap, and selector", () => {
  const local = makeHistory(3);
  const signed = makeHistory(5);
  const opening = transitionDocumentHistory(INITIAL_DOCUMENT_HISTORY, {
    run: 1,
    type: "open-started",
  });
  // opened(null) & opened(0 stops) -> unavailable; open-failed -> failed.
  expect(
    transitionDocumentHistory(opening, {
      history: null,
      run: 1,
      type: "opened",
    }),
  ).toEqual({ run: 1, status: "unavailable" });
  expect(
    transitionDocumentHistory(opening, {
      history: makeHistory(0),
      run: 1,
      type: "opened",
    }),
  ).toEqual({ run: 1, status: "unavailable" });
  expect(
    transitionDocumentHistory(opening, {
      message: "db locked",
      run: 1,
      type: "open-failed",
    }),
  ).toEqual({ message: "db locked", run: 1, status: "failed" });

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

  // seeked (clamp & NaN), stepped, play-toggled, tick, newer-found
  const seeked0 = transitionDocumentHistory(ready, {
    index: -5,
    type: "seeked",
  });
  expect(seeked0.status === "ready" && seeked0.selectedIndex).toBe(0);
  expect(
    transitionDocumentHistory(seeked0, { index: Number.NaN, type: "seeked" }),
  ).toBe(seeked0);
  const stepped = transitionDocumentHistory(seeked0, {
    delta: 1,
    type: "stepped",
  });
  expect(stepped.status === "ready" && stepped.selectedIndex).toBe(1);
  const stop1: ShownDocumentHistoryStop = {
    change: EMPTY_CHANGE,
    index: 1,
    view: makeView("stop 1"),
  };
  const shownStop1 = transitionDocumentHistory(stepped, {
    history: local,
    stop: stop1,
    type: "shown",
  });
  const playing = transitionDocumentHistory(shownStop1, {
    type: "play-toggled",
  });
  expect(playing.status === "ready" && playing.playing).toBe(true);
  const ticked = transitionDocumentHistory(playing, { type: "tick" });
  expect(ticked.status === "ready" && ticked.selectedIndex).toBe(2);
  expect(ticked.status === "ready" && ticked.playing).toBe(false);
  const withNewer = transitionDocumentHistory(ticked, {
    run: 1,
    type: "newer-found",
  });
  expect(withNewer.status === "ready" && withNewer.newerAvailable).toBe(true);

  const stop: ShownDocumentHistoryStop = {
    change: EMPTY_CHANGE,
    index: 2,
    view: makeView("stop 2"),
  };
  const withStop = transitionDocumentHistory(withNewer, {
    history: local,
    stop,
    type: "shown",
  });
  expect(withStop.status === "ready" && withStop.shown).toBe(stop);
  expect(
    transitionDocumentHistory(withNewer, {
      history: signed,
      stop,
      type: "shown",
    }),
  ).toBe(withNewer);
  expect(
    transitionDocumentHistory(withStop, {
      history: local,
      message: "corrupt stop",
      type: "replay-failed",
    }),
  ).toEqual({ message: "corrupt stop", run: 1, status: "failed" });

  // Swap to signed replay retains underlying local handle and marks stops non-current.
  const onSigned = transitionDocumentHistory(withStop, {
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
