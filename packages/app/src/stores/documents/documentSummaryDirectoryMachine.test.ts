import { expect, test } from "bun:test";
import {
  DIRECTORY_IDLE,
  transitionDocumentSummaryDirectory,
} from "./documentSummaryDirectoryMachine";

// Exhaustive 20-case matrix and coalescing live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_explorer.rs`). This test exercises all 4 statuses and all 5
// event variants end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("documentSummaryDirectoryMachine adapter covers every status, event, and singleton", () => {
  const loading = transitionDocumentSummaryDirectory(DIRECTORY_IDLE, {
    type: "load-requested",
  });
  expect(loading).toEqual({ status: "loading" });

  const reload = transitionDocumentSummaryDirectory(loading, {
    type: "persisted",
  });
  expect(reload).toEqual({ status: "loading-with-reload" });
  expect(
    transitionDocumentSummaryDirectory(reload, { type: "persisted" }),
  ).toBe(reload);

  const nextPass = transitionDocumentSummaryDirectory(reload, {
    type: "pass-started",
  });
  expect(nextPass).toEqual({ status: "loading" });

  expect(
    transitionDocumentSummaryDirectory(nextPass, { type: "loop-finished" }),
  ).toBe(DIRECTORY_IDLE);

  const disposed = transitionDocumentSummaryDirectory(reload, {
    type: "disposed",
  });
  expect(disposed).toEqual({ status: "disposed" });
  expect(
    transitionDocumentSummaryDirectory(disposed, { type: "load-requested" }),
  ).toBe(disposed);
});
