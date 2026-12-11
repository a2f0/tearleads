import { expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import {
  initialDocumentSummaryLoad,
  transitionDocumentSummaryLoad,
} from "./documentSummaryLoadMachine";

const SUMMARY = { id: "local-1", title: "Note" } as DocumentSummary;
const OTHER = { id: "local-1", title: "Renamed" } as DocumentSummary;

// Exhaustive transition edge cases live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_explorer.rs`). This test exercises every status and event
// variant end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("documentSummaryLoadMachine adapter covers every status, event, and JS reference boundary", () => {
  const initialLoaded = initialDocumentSummaryLoad(SUMMARY);
  expect(initialLoaded).toEqual({ documentSummary: SUMMARY, status: "loaded" });
  expect(
    transitionDocumentSummaryLoad(initialLoaded, {
      documentSummary: SUMMARY,
      type: "known",
    }),
  ).toBe(initialLoaded);
  expect(
    transitionDocumentSummaryLoad(initialLoaded, {
      documentSummary: OTHER,
      type: "known",
    }),
  ).toEqual({ documentSummary: OTHER, status: "loaded" });

  // loading -> missing -> retry (stays missing with new request) -> loaded
  const loading = transitionDocumentSummaryLoad(
    initialDocumentSummaryLoad(null),
    { request: 1, type: "load-started" },
  );
  const missing = transitionDocumentSummaryLoad(loading, {
    documentSummary: null,
    request: 1,
    type: "load-finished",
  });
  expect(missing).toEqual({ request: 1, status: "missing" });
  const retryingMissing = transitionDocumentSummaryLoad(missing, {
    request: 2,
    type: "load-started",
  });
  expect(retryingMissing).toEqual({ request: 2, status: "missing" });
  expect(
    transitionDocumentSummaryLoad(retryingMissing, {
      documentSummary: SUMMARY,
      request: 2,
      type: "load-finished",
    }),
  ).toEqual({ documentSummary: SUMMARY, status: "loaded" });

  // loading -> failed -> reload
  const failed = transitionDocumentSummaryLoad(loading, {
    message: "read failed",
    request: 1,
    type: "load-failed",
  });
  expect(failed).toEqual({
    message: "read failed",
    request: 1,
    status: "failed",
  });
  expect(
    transitionDocumentSummaryLoad(failed, { request: 3, type: "load-started" }),
  ).toEqual({ request: 3, status: "loading" });
});
