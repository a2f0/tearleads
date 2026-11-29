import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import { useLog } from "../../providers/logging/LogProvider";
import { useDocument } from "../../stores/documents/DocumentsProvider";
import { useDocumentRowWriters } from "../../stores/documents/useDocumentRowWriters";
import { useDocumentRowEditing } from "../shared/useDocumentRowEditing";
import type { TodoRowWrite } from "./todoItemActions";
import { buildTodoListModel, type TodoSortMode } from "./todoItems";
import {
  TODO_LIST_DOCUMENT_KIND,
  type TodoListDocumentFields,
} from "./todoListDocumentDefinition";

/**
 * The open to-do list: its items as a model read through the in-flight cell
 * overlay (a checkbox or a keystroke shows before the store write lands), and
 * one way to apply planned row writes. Writes start in plan order, so the
 * store queues them in that order; each is an independent merge-safe edit.
 * A write the store rejects is logged and its row's staged cells dropped, so
 * the list shows what was stored rather than an edit that never landed.
 */
export function useTodoListDocument(sortMode: TodoSortMode) {
  const document = useDocument();
  const { canWrite } = document;
  const { clearRow, readCell, stageCell } = useDocumentRowEditing(
    document.rows,
  );
  const resolveRowWriter = useDocumentRowWriters(document.rows.length > 0);
  const model = useMemo(
    () => buildTodoListModel(document.rows, readCell, sortMode),
    [document.rows, readCell, sortMode],
  );
  const { addRow, removeRow, setStructuredFields, updateRowFields } = document;
  const { logError } = useLog();

  const applyWrites = useCallback(
    (writes: ReadonlyArray<TodoRowWrite>) => {
      if (!canWrite) return;
      for (const write of writes) {
        let pending: Promise<unknown>;
        switch (write.type) {
          case "add":
            pending = addRow(write.fields);
            break;
          case "update":
            for (const [field, value] of Object.entries(write.patch)) {
              stageCell(write.id, field, value);
            }
            pending = updateRowFields(write.id, write.patch);
            break;
          case "remove":
            clearRow(write.id);
            pending = removeRow(write.id);
            break;
          default: {
            const unreachable: never = write;
            throw new Error(`Unknown to-do write ${String(unreachable)}`);
          }
        }
        void pending.catch((error: unknown) => {
          if (write.type === "update") clearRow(write.id);
          // A database released by an identity switch is teardown, not a
          // failed edit.
          if (!isDatabaseUnavailableError(error)) {
            logError("Failed to save a to-do list change", error);
          }
        });
      }
    },
    [
      addRow,
      canWrite,
      clearRow,
      logError,
      removeRow,
      stageCell,
      updateRowFields,
    ],
  );

  const updateItem = useCallback(
    (id: string, patch: Readonly<Record<string, string>>) =>
      applyWrites([{ id, patch, type: "update" }]),
    [applyWrites],
  );

  const setListFields = useCallback(
    (patch: Partial<TodoListDocumentFields>) => {
      if (canWrite) {
        void setStructuredFields(TODO_LIST_DOCUMENT_KIND, patch);
      }
    },
    [canWrite, setStructuredFields],
  );

  return {
    applyWrites,
    canWrite,
    currentAuthorId: document.currentAuthorId,
    model,
    ready: document.ready,
    resolveRowWriter,
    setListFields,
    structuredFields: document.structuredFields,
    updateItem,
  };
}
