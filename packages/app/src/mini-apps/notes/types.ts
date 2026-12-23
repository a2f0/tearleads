import type { ReactNode } from "react";

export interface NotesAppProps {
  noteId?: string;
  containerId?: string | null;
  documentId?: string | null;
}

export interface ActiveNoteSelection {
  noteId: string;
  containerId?: string | null;
  documentId?: string | null;
}

export type SelectNoteRoute = (
  selection: ActiveNoteSelection,
  options?: { replace?: boolean | undefined },
) => void;

export type NotesSetSidebar = (sidebar: ReactNode | null) => void;
