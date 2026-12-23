import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { TODO_ITEM_FIELDS } from "@tearleads/app-domain/document-types/todo-list/todoItemFields";
import { compareOrderKeys } from "@tearleads/app-domain/document-types/todo-list/todoOrder";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { rowWritersByPeer } from "../../../test/helpers/rowWriters";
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

function install(
  updateRowFields: () => Promise<void>,
  addRow: (fields: Record<string, string>) => Promise<string> = () =>
    Promise.resolve("new"),
) {
  const logError = mock(() => undefined);
  spyOn(DocumentsProvider, "useDocument").mockImplementation(
    () =>
      ({
        addRow,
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
  spyOn(RowWriters, "useDocumentRowWriters").mockReturnValue(
    rowWritersByPeer({}),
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

test("two quick adds keep their order before either row lands", () => {
  const added: Array<Record<string, string>> = [];
  install(
    () => Promise.resolve(),
    (fields) => {
      added.push(fields);
      return new Promise<string>(() => undefined);
    },
  );
  const view = renderHook(() => useTodoListDocument("manual"));
  act(() => {
    void view.result.current.addItem({ text: "Eggs" });
  });
  act(() => {
    void view.result.current.addItem({ text: "Bread" });
  });

  const [first, second] = added.map((fields) => fields[TODO_ITEM_FIELDS.order]);
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(compareOrderKeys(first ?? "", "V")).toBe(1);
  expect(compareOrderKeys(second ?? "", first ?? "")).toBe(1);
});

test("a rejected edit drops only the cells it staged", async () => {
  let reject: (error: Error) => void = () => undefined;
  install(
    () =>
      new Promise<void>((_resolve, rejectWrite) => {
        reject = rejectWrite;
      }),
  );
  const view = renderHook(() => useTodoListDocument("manual"));
  act(() => view.result.current.updateItem("a", { text: "Buy oat milk" }));
  act(() =>
    view.result.current.applyWrites([
      {
        id: "a",
        patch: { [TODO_ITEM_FIELDS.notes]: "2 cartons" },
        type: "update",
      },
    ]),
  );
  // Only the later notes write fails; the text edit is still on its way.
  act(() => reject(new Error("disk full")));

  await waitFor(() =>
    expect(view.result.current.model.itemsById.get("a")?.notes).toBe(""),
  );
  expect(view.result.current.model.itemsById.get("a")?.text).toBe(
    "Buy oat milk",
  );
});

test("an add reports whether it landed", async () => {
  install(
    () => Promise.resolve(),
    () => Promise.reject(new Error("disk full")),
  );
  const view = renderHook(() => useTodoListDocument("manual"));
  let added: boolean | undefined;
  await act(async () => {
    added = await view.result.current.addItem({ text: "Eggs" });
  });
  expect(added).toBe(false);
});
