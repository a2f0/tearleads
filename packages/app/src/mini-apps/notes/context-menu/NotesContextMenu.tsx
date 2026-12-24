import { type ContextMenuState, Menu, MenuItem } from "@tearleads/windowing";
import { type MouseEvent, useCallback } from "react";
import {
  NotePencilIcon,
  TrashIcon,
} from "../../../components/icons/themedIcons";
import { useMiniAppListContextMenu } from "../../shared/list-panel/useMiniAppListContextMenu";
import { NOTES_LABELS } from "../labels";

export type NotesContextMenuTarget =
  | { kind: "area" }
  | { kind: "note"; noteId: string };

export type NotesContextMenuState = ContextMenuState<NotesContextMenuTarget>;

const AREA_TARGET: NotesContextMenuTarget = { kind: "area" };

function noteTarget(noteId: string): NotesContextMenuTarget {
  return { kind: "note", noteId };
}

export interface NotesContextMenuModel {
  closeContextMenu: () => void;
  /** Whether the note of the menu can be moved to Trash. */
  canDeleteContextMenuNote: boolean;
  contextMenu: NotesContextMenuState | null;
  deleteContextMenuNote: () => Promise<void>;
  handleAreaContextMenu: (event: MouseEvent<HTMLElement>) => void;
  handleNoteContextMenu: (
    event: MouseEvent<HTMLElement>,
    noteId: string,
  ) => void;
}

export function useNotesContextMenu(params: {
  canDeleteNote: (noteId: string) => boolean;
  deleteNote: (noteId: string) => Promise<void>;
}): NotesContextMenuModel {
  const { canDeleteNote, deleteNote } = params;
  const {
    closeContextMenu,
    contextMenu,
    handleAreaContextMenu,
    handleRowContextMenu: handleNoteContextMenu,
  } = useMiniAppListContextMenu({
    areaTarget: AREA_TARGET,
    rowTarget: noteTarget,
  });

  const deleteContextMenuNote = useCallback(async () => {
    if (contextMenu?.id.kind !== "note") {
      return;
    }

    const noteId = contextMenu.id.noteId;
    closeContextMenu();
    await deleteNote(noteId);
  }, [closeContextMenu, contextMenu, deleteNote]);

  return {
    canDeleteContextMenuNote:
      contextMenu?.id.kind === "note" && canDeleteNote(contextMenu.id.noteId),
    closeContextMenu,
    contextMenu,
    deleteContextMenuNote,
    handleAreaContextMenu,
    handleNoteContextMenu,
  };
}

export function NotesContextMenuLayer(params: {
  canDeleteContextMenuNote: boolean;
  closeContextMenu: () => void;
  contextMenu: NotesContextMenuState | null;
  createNote: () => void;
  deleteContextMenuNote: () => Promise<void>;
  ready: boolean;
}) {
  const {
    canDeleteContextMenuNote,
    closeContextMenu,
    contextMenu,
    createNote,
    deleteContextMenuNote,
    ready,
  } = params;

  if (!contextMenu) {
    return null;
  }

  return (
    <Menu
      position={contextMenu.position}
      onClose={closeContextMenu}
      direction="down"
    >
      {contextMenu.id.kind === "area" ? (
        <MenuItem
          icon={NotePencilIcon}
          label={NOTES_LABELS.newNoteAction}
          disabled={!ready}
          onClick={() => {
            closeContextMenu();
            createNote();
          }}
        />
      ) : (
        <MenuItem
          icon={TrashIcon}
          label={NOTES_LABELS.deleteNoteAction}
          disabled={!canDeleteContextMenuNote}
          onClick={() => {
            void deleteContextMenuNote();
          }}
        />
      )}
    </Menu>
  );
}
