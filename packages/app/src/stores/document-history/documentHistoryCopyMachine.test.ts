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
// (`slices/tests_history.rs`). This test checks JS DocumentSummary forwarding and singletons.
test("documentHistoryCopyMachine adapter carries DocumentSummary and preserves no-op/idle identity", () => {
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
  const saving = transitionDocumentHistoryCopy(confirming, {
    run: 1,
    type: "confirmed",
  });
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
