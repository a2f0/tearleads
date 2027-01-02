import { expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import {
  type DocumentHistoryCopyEvent,
  type DocumentHistoryCopyState,
  IDLE_DOCUMENT_HISTORY_COPY,
  transitionDocumentHistoryCopy,
} from "./documentHistoryCopyMachine";

const COPY: DocumentSummary = {
  containerId: "folder-1",
  documentId: null,
  documentKind: "note",
  id: "copy-1",
  title: "an earlier version",
  updatedAt: "2030-01-01T12:00:00.000Z",
};

/** The state that `events` lead to from idle. */
const after = (...events: DocumentHistoryCopyEvent[]) =>
  events.reduce<DocumentHistoryCopyState>(
    (state, event) => transitionDocumentHistoryCopy(state, event),
    IDLE_DOCUMENT_HISTORY_COPY,
  );
const requested = (index: number, versionTime: string | null) =>
  ({ index, type: "requested", versionTime }) as const;
const SAVING = [requested(3, "noon"), { run: 1, type: "confirmed" }] as const;
const finished = (copy: DocumentSummary | null) =>
  ({ copy, run: 1, type: "finished" }) as const;
const stopShown = (index: number | null) =>
  ({ index, type: "stop-shown" }) as const;

// Exhaustive copy transition coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_history.rs`). These tests exercise all 5 statuses, all 7 events,
// null/defined optional fields, and idle singletons end-to-end through Rust.
test.each<[DocumentHistoryCopyEvent[], DocumentHistoryCopyState]>([
  [[requested(1, null)], { index: 1, status: "confirming", versionTime: null }],
  [
    [requested(3, "noon")],
    { index: 3, status: "confirming", versionTime: "noon" },
  ],
  [
    [requested(3, "noon"), { type: "withdrawn" }],
    { index: 3, status: "refused" },
  ],
  [[...SAVING, stopShown(null)], { index: null, run: 1, status: "saving" }],
  [
    [...SAVING, stopShown(null), finished(null)],
    { index: null, status: "refused" },
  ],
  [[...SAVING, finished(COPY)], { copy: COPY, index: 3, status: "saved" }],
])("%j leads to %j", (events, expected) => {
  expect(after(...events)).toEqual(expected);
});

test.each<[DocumentHistoryCopyEvent[]]>([
  [[requested(1, null), { type: "cancelled" }]],
  [[...SAVING, finished(null), { type: "scope-changed" }]],
  [[...SAVING, finished(COPY), stopShown(4)]],
])("%j leads back to idle", (events) => {
  expect(after(...events)).toBe(IDLE_DOCUMENT_HISTORY_COPY);
});

test("an outcome stays while its stop is shown", () => {
  const saved = after(...SAVING, finished(COPY));
  expect(transitionDocumentHistoryCopy(saved, stopShown(3))).toBe(saved);
});
