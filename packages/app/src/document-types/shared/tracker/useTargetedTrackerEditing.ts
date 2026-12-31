import { useCallback, useEffect, useState } from "react";
import { useStructuredDocumentEditing } from "../structured/StructuredDocument";

/** Owns the document edit mode and its optional row-specific target. */
export function useTargetedTrackerEditing(
  canWrite: boolean,
  initialEditing = false,
) {
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [isEditing, enterEditing, toggleDocumentEditing] =
    useStructuredDocumentEditing(canWrite, initialEditing);

  useEffect(() => {
    if (!canWrite || !isEditing) {
      setEditingRowId(null);
    }
  }, [canWrite, isEditing]);

  const enterRowEdit = useCallback(
    (id: string) => {
      if (!canWrite) {
        return;
      }
      setEditingRowId(id);
      enterEditing();
    },
    [canWrite, enterEditing],
  );
  const toggleEditing = useCallback(() => {
    setEditingRowId(null);
    toggleDocumentEditing();
  }, [toggleDocumentEditing]);

  return {
    editingRowId,
    enterRowEdit: canWrite ? enterRowEdit : undefined,
    isEditing,
    toggleEditing,
  };
}
