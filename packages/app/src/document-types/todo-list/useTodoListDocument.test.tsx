import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import * as LogProvider from "../../providers/logging/LogProvider";
import * as DocumentsProvider from "../../stores/documents/DocumentsProvider";
import * as RowWriters from "../../stores/documents/useDocumentRowWriters";
import { todoRow } from "./todoRows.testUtils";
import { useTodoListDocument } from "./useTodoListDocument";

afterEach(() => {
  cleanup();
  mock.restore();
});

// One stable rows array, as the store snapshot keeps between renders.
const rows = [todoRow("a", { order: "V", text: "Buy milk" })];

function install(updateRowFields: () => Promise<void>) {
  const logError = mock(() => undefined);
  spyOn(DocumentsProvider, "useDocument").mockImplementation(
    () =>
      ({
        addRow: () => Promise.resolve("new"),
        canWrite: true,
        currentAuthorId: null,
        ready: true,
        removeRow: () => Promise.resolve(),
        rows,
        setStructuredFields: () => Promise.resolve(),
        structuredFields: {},
        updateRowFields,
      }) as unknown as ReturnType<typeof DocumentsProvider.useDocument>,
  );
  spyOn(RowWriters, "useDocumentRowWriters").mockImplementation(
    () => () => null,
  );
  spyOn(LogProvider, "useLog").mockImplementation(
    () => ({ logError }) as unknown as ReturnType<typeof LogProvider.useLog>,
  );
  return { logError };
}

const complete = {
  id: "a",
  patch: { completedAt: "2026-11-28T09:30:00.000Z" },
  type: "update",
} as const;

test("a rejected write is logged and the staged check-off is dropped", async () => {
  const { logError } = install(() => Promise.reject(new Error("disk full")));
  const view = renderHook(() => useTodoListDocument("manual"));
  act(() => view.result.current.applyWrites([complete]));

  await waitFor(() =>
    expect(logError).toHaveBeenCalledWith(
      "Failed to save a to-do list change",
      expect.any(Error),
    ),
  );
  await waitFor(() =>
    expect(view.result.current.model.itemsById.get("a")?.completed).toBe(false),
  );
});

test("a pending write shows at once through the overlay", () => {
  const { logError } = install(() => new Promise<void>(() => undefined));
  const view = renderHook(() => useTodoListDocument("manual"));
  act(() => view.result.current.applyWrites([complete]));
  expect(view.result.current.model.itemsById.get("a")?.completed).toBe(true);
  expect(logError).not.toHaveBeenCalled();
});
