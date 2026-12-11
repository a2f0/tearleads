import { expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import {
  initialDocumentSummaryLoad,
  transitionDocumentSummaryLoad,
} from "./documentSummaryLoadMachine";

const SUMMARY = { id: "local-1", title: "Note" } as DocumentSummary;
const OTHER = { id: "local-1", title: "Renamed" } as DocumentSummary;

// Exhaustive transition edge cases live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_explorer.rs`). This test checks initializers and JS object identity.
test("documentSummaryLoadMachine adapter preserves DocumentSummary references and no-op identity", () => {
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
});
