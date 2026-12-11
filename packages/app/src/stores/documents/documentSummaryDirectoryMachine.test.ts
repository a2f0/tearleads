import { expect, test } from "bun:test";
import {
  DIRECTORY_IDLE,
  transitionDocumentSummaryDirectory,
} from "./documentSummaryDirectoryMachine";

// Exhaustive 20-case matrix and coalescing live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_explorer.rs`). This test checks the JS↔Rust adapter and idle singleton.
test("documentSummaryDirectoryMachine adapter round-trips through Rust and returns DIRECTORY_IDLE", () => {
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

  expect(
    transitionDocumentSummaryDirectory(reload, { type: "loop-finished" }),
  ).toBe(DIRECTORY_IDLE);
});
