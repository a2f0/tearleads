import { useCallback, useEffect, useId, useState } from "react";
import { MiniAppSelect } from "../../../components/mini-app/MiniAppLayout";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";

function defaultFolderSelectionId(
  defaultFolderId: string | null,
  folderOptions: ReadonlyArray<ContainerSelectOption>,
): string {
  return (
    (defaultFolderId &&
      folderOptions.find((option) => option.id === defaultFolderId)?.id) ??
    folderOptions[0]?.id ??
    ""
  );
}

export function useCreateCalendarFolderSelection(
  defaultFolderId: string | null,
  folderOptions: ReadonlyArray<ContainerSelectOption>,
) {
  const [selection, setSelection] = useState<{
    readonly folderId: string;
    readonly localIdsByFolder: Readonly<Record<string, string>>;
  }>(() => {
    const initialFolderId = defaultFolderSelectionId(
      defaultFolderId,
      folderOptions,
    );
    return {
      folderId: initialFolderId,
      localIdsByFolder: initialFolderId
        ? { [initialFolderId]: crypto.randomUUID() }
        : {},
    };
  });

  useEffect(() => {
    if (selection.folderId !== "" || folderOptions.length === 0) return;
    const nextFolderId = defaultFolderSelectionId(
      defaultFolderId,
      folderOptions,
    );
    if (!nextFolderId) return;
    setSelection((prev) =>
      prev.folderId !== ""
        ? prev
        : {
            folderId: nextFolderId,
            localIdsByFolder: prev.localIdsByFolder[nextFolderId]
              ? prev.localIdsByFolder
              : {
                  ...prev.localIdsByFolder,
                  [nextFolderId]: crypto.randomUUID(),
                },
          },
    );
  }, [defaultFolderId, folderOptions, selection.folderId]);

  const selectedFolderId =
    selection.folderId === ""
      ? null
      : (folderOptions.find((option) => option.id === selection.folderId)?.id ??
        null);
  const missingSelectedFolder =
    selection.folderId !== "" &&
    selectedFolderId === null &&
    folderOptions.length > 0;
  const localId = selectedFolderId
    ? (selection.localIdsByFolder[selectedFolderId] ?? null)
    : null;

  const selectFolder = useCallback((nextFolderId: string) => {
    setSelection((prev) => ({
      folderId: nextFolderId,
      localIdsByFolder: prev.localIdsByFolder[nextFolderId]
        ? prev.localIdsByFolder
        : {
            ...prev.localIdsByFolder,
            [nextFolderId]: crypto.randomUUID(),
          },
    }));
  }, []);

  return {
    hasSelectedFolder: selection.folderId !== "",
    localId,
    missingSelectedFolder,
    selectedFolderId,
    selectFolder,
  };
}

export function CalendarCreateFolderSelect(params: {
  readonly disabled: boolean;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly missingSelectedFolder: boolean;
  readonly onChange: (folderId: string) => void;
  readonly value: string;
}) {
  const { disabled, folderOptions, missingSelectedFolder, onChange, value } =
    params;
  const folderSelectId = useId();
  return (
    <div className="calendar-event-form-field">
      <label className="calendar-event-form-field" htmlFor={folderSelectId}>
        <span>Folder</span>
        <MiniAppSelect
          disabled={disabled}
          id={folderSelectId}
          onChange={(event) => onChange(event.target.value)}
          value={value}
        >
          {missingSelectedFolder ? (
            <option disabled value="">
              Choose a folder…
            </option>
          ) : null}
          {folderOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.secondaryLabel
                ? `${option.label} (${option.secondaryLabel})`
                : option.label}
            </option>
          ))}
        </MiniAppSelect>
      </label>
      {missingSelectedFolder ? (
        <p className="calendar-event-form-error" role="alert">
          The selected folder is no longer writable. Choose another folder to
          continue.
        </p>
      ) : null}
    </div>
  );
}
