import { expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import {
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

// Exhaustive copy transition coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_history.rs`). This test exercises all 5 statuses, all 7 events,
// null/defined optional fields, and idle singletons end-to-end through Rust.
test("documentHistoryCopyMachine adapter covers every status, event, and nullable field boundary", () => {
  // requested with null versionTime -> cancelled -> IDLE
  const confirmingNull = transitionDocumentHistoryCopy(
    IDLE_DOCUMENT_HISTORY_COPY,
    { index: 1, type: "requested", versionTime: null },
  );
  expect(confirmingNull).toEqual({
    index: 1,
    status: "confirming",
    versionTime: null,
  });
  expect(
    transitionDocumentHistoryCopy(confirmingNull, { type: "cancelled" }),
  ).toBe(IDLE_DOCUMENT_HISTORY_COPY);

  // confirming -> withdrawn -> refused
  const confirming = transitionDocumentHistoryCopy(IDLE_DOCUMENT_HISTORY_COPY, {
    index: 3,
    type: "requested",
    versionTime: "noon",
  });
  expect(confirming).toEqual({
    index: 3,
    status: "confirming",
    versionTime: "noon",
  });
  expect(
    transitionDocumentHistoryCopy(confirming, { type: "withdrawn" }),
  ).toEqual({ index: 3, status: "refused" });

  // confirming -> saving -> stop-shown(null) -> finished(null) -> refused(null) -> scope-changed -> IDLE
  const saving = transitionDocumentHistoryCopy(confirming, {
    run: 1,
    type: "confirmed",
  });
  const savingDetached = transitionDocumentHistoryCopy(saving, {
    index: null,
    type: "stop-shown",
  });
  expect(savingDetached).toEqual({ index: null, run: 1, status: "saving" });
  const refusedDetached = transitionDocumentHistoryCopy(savingDetached, {
    copy: null,
    run: 1,
    type: "finished",
  });
  expect(refusedDetached).toEqual({ index: null, status: "refused" });
  expect(
    transitionDocumentHistoryCopy(refusedDetached, { type: "scope-changed" }),
  ).toBe(IDLE_DOCUMENT_HISTORY_COPY);

  // saving -> finished(COPY) -> stop-shown(same: identity; other: IDLE)
  const saved = transitionDocumentHistoryCopy(saving, {
    copy: COPY,
    run: 1,
    type: "finished",
  });
  expect(saved).toEqual({ copy: COPY, index: 3, status: "saved" });
  expect(
    transitionDocumentHistoryCopy(saved, { index: 3, type: "stop-shown" }),
  ).toBe(saved);
  expect(
    transitionDocumentHistoryCopy(saved, { index: 4, type: "stop-shown" }),
  ).toBe(IDLE_DOCUMENT_HISTORY_COPY);
});
