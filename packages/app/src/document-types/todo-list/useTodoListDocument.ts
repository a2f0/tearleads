import { TODO_ITEM_FIELDS } from "@tearleads/app-domain/document-types/todo-list/todoItemFields";
import {
  TODO_LIST_DOCUMENT_KIND,
  type TodoListDocumentFields,
} from "@tearleads/app-domain/document-types/todo-list/todoListDocumentDefinition";
import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import { useCallback, useMemo, useRef } from "react";
import { useLog } from "../../providers/logging/LogProvider";
import { useDocument } from "../../stores/documents/DocumentsProvider";
import { useDocumentRowWriters } from "../../stores/documents/useDocumentRowWriters";
import { useDocumentRowEditing } from "../shared/useDocumentRowEditing";
import { planAddItem, type TodoRowWrite } from "./todoItemActions";
import {
  buildTodoListModel,
  type TodoListModel,
  type TodoSortMode,
} from "./todoItems";

type TodoDocument = ReturnType<typeof useDocument>;
type RowOverlay = ReturnType<typeof useDocumentRowEditing>;

/**
 * Applies planned row writes; the promise reports whether every one landed.
 * Writes start in plan order, so the store queues them in that order; each is
 * an independent merge-safe edit, so a plan can land in part (one subtask of a
 * completed parent can stay open if only its write fails). A write the store
 * rejects is logged and the cells it staged dropped, so the list shows what
 * was stored rather than an edit that never landed.
 */
function useTodoRowWrites(document: TodoDocument, overlay: RowOverlay) {
  const { addRow, canWrite, removeRow, updateRowFields } = document;
  const { clearRow, stageCell, unstageCells } = overlay;
  const { logError } = useLog();
  return useCallback(
    (writes: ReadonlyArray<TodoRowWrite>): Promise<boolean> => {
      if (!canWrite) return Promise.resolve(false);
      const results = writes.map((write) => {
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
        return pending.then(
          () => true,
          (error: unknown) => {
            if (write.type === "update") unstageCells(write.id, write.patch);
            // A database released by an identity switch is teardown, not a
            // failed edit.
            if (!isDatabaseUnavailableError(error)) {
              logError("Failed to save a to-do list change", error);
            }
            return false;
          },
        );
      });
      return Promise.all(results).then((landed) => landed.every(Boolean));
    },
    [
      addRow,
      canWrite,
      clearRow,
      logError,
      removeRow,
      stageCell,
      unstageCells,
      updateRowFields,
    ],
  );
}

/**
 * Adds an item at the end of its siblings. A new row reaches the model only
 * once its store write lands, so two quick adds would both plan "after the
 * current last item" and tie; the last key handed out per parent is kept and
 * the next add is planned after it.
 */
function useTodoAddItem(
  model: TodoListModel,
  writeAll: (writes: ReadonlyArray<TodoRowWrite>) => Promise<boolean>,
) {
  const lastAddedOrder = useRef(new Map<string, string>());
  return useCallback(
    (input: {
      readonly fields?: Readonly<Record<string, string>> | undefined;
      readonly parentId?: string | undefined;
      readonly text: string;
    }) => {
      const parentKey = input.parentId ?? "";
      const write = planAddItem(model, {
        ...input,
        after: lastAddedOrder.current.get(parentKey),
      });
      if (write?.type !== "add") return Promise.resolve(false);
      const order = write.fields[TODO_ITEM_FIELDS.order];
      if (order) lastAddedOrder.current.set(parentKey, order);
      return writeAll([write]);
    },
    [model, writeAll],
  );
}

/**
 * The open to-do list: its items as a model read through the in-flight cell
 * overlay (a checkbox or a keystroke shows before the store write lands), and
 * the ways to change it.
 */
export function useTodoListDocument(sortMode: TodoSortMode) {
  const document = useDocument();
  const { canWrite, setStructuredFields } = document;
  const overlay = useDocumentRowEditing(document.rows);
  const { readCell } = overlay;
  const resolveRowWriter = useDocumentRowWriters(document.rows.length > 0);
  const model = useMemo(
    () => buildTodoListModel(document.rows, readCell, sortMode),
    [document.rows, readCell, sortMode],
  );
  const writeAll = useTodoRowWrites(document, overlay);
  const applyWrites = useCallback(
    (writes: ReadonlyArray<TodoRowWrite>) => {
      void writeAll(writes);
    },
    [writeAll],
  );
  const addItem = useTodoAddItem(model, writeAll);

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
    addItem,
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
