import {
  DEFAULT_DOCUMENT_KIND,
  type DocumentSummary,
} from "@tearleads/client-sdk";
import { isOpenEngineDocumentBlank } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import { useDocumentSummaries } from "../../../stores/documents/useDocumentSummaries";
import { useDocumentTrash } from "../../shared/trash/useDocumentTrash";
import type { ActiveNoteSelection, SelectNoteRoute } from "../types";
import { useArrivedNote } from "./useArrivedNote";
import { useNotesDraft, useShownDraft } from "./useNotesDraft";

interface NotesDirectoryInput {
  autoSelectInitialNote: boolean;
  explicitSelection: ActiveNoteSelection | null;
  selectNoteRoute: SelectNoteRoute;
}

function compareNoteSummaries(
  left: DocumentSummary,
  right: DocumentSummary,
): number {
  const updatedAtComparison = right.updatedAt.localeCompare(left.updatedAt);
  return updatedAtComparison === 0
    ? right.id.localeCompare(left.id)
    : updatedAtComparison;
}

function resolveSelectedNoteId(
  currentNoteId: string | null,
  nextNotes: ReadonlyArray<DocumentSummary>,
  explicitNoteId: string | null,
  emptyNoteId: string,
): string {
  // A window has a route of its own, so this holds there too. It keeps a note
  // selected that has just been stored, until the list hears of it.
  if (explicitNoteId) {
    return explicitNoteId;
  }
  if (
    currentNoteId &&
    (currentNoteId === emptyNoteId ||
      nextNotes.some((note) => note.id === currentNoteId))
  ) {
    return currentNoteId;
  }

  return nextNotes[0]?.id ?? emptyNoteId;
}

// Keeps the in-memory note selection valid as the database comes online and the
// note list changes (e.g. a note is created or deleted out from under it).
function useSyncSelectedNote(input: {
  autoSelectInitialNote: boolean;
  emptyNoteId: string;
  explicitNoteId: string | null;
  notes: ReadonlyArray<DocumentSummary>;
  ready: boolean;
  selectNoteRoute: SelectNoteRoute;
}) {
  const appData = useTearleadsRuntime();
  const {
    autoSelectInitialNote,
    emptyNoteId,
    explicitNoteId,
    notes,
    ready,
    selectNoteRoute,
  } = input;
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(
    explicitNoteId,
  );

  useEffect(() => {
    if (explicitNoteId) {
      setSelectedNoteId(explicitNoteId);
    } else if (!autoSelectInitialNote) {
      setSelectedNoteId(null);
    }
  }, [autoSelectInitialNote, explicitNoteId]);

  useEffect(() => {
    if (!autoSelectInitialNote && !explicitNoteId) {
      return;
    }

    if (appData.infra.dbStatus !== "ready") {
      if (!explicitNoteId && selectedNoteId !== null) {
        setSelectedNoteId(null);
      }
      return;
    }

    if (!ready) {
      return;
    }

    const nextSelectedNoteId = resolveSelectedNoteId(
      selectedNoteId,
      notes,
      explicitNoteId,
      emptyNoteId,
    );
    if (nextSelectedNoteId === selectedNoteId) {
      return;
    }

    setSelectedNoteId(nextSelectedNoteId);
    if (!explicitNoteId) {
      selectNoteRoute({ noteId: nextSelectedNoteId }, { replace: true });
    }
  }, [
    appData.infra.dbStatus,
    autoSelectInitialNote,
    emptyNoteId,
    explicitNoteId,
    notes,
    ready,
    selectedNoteId,
    selectNoteRoute,
  ]);

  return { selectedNoteId, setSelectedNoteId };
}

// Move-to-trash handler for the selected/any note: relink it into its org's
// Trash (org-aware, lazily provisioned) instead of hard-deleting, then keep the
// selection valid. A blank note is not stored, so it is only left. Extracted from
// useNotesDirectory to keep that hook focused.
function useDeleteNote(input: {
  isBlankNote: (noteId: string) => boolean;
  mergeNoteSummary: (summary: DocumentSummary) => void;
  moveToTrash: (document: DocumentSummary) => Promise<DocumentSummary | null>;
  selectNoteRoute: SelectNoteRoute;
  selectedNoteId: string | null;
  setSelectedNoteId: (noteId: string) => void;
  takeDraft: () => DocumentSummary;
  visibleNotes: ReadonlyArray<DocumentSummary>;
}) {
  const appData = useTearleadsRuntime();
  const {
    isBlankNote,
    mergeNoteSummary,
    moveToTrash,
    selectNoteRoute,
    selectedNoteId,
    setSelectedNoteId,
    takeDraft,
    visibleNotes,
  } = input;
  return useCallback(
    async (noteId: string) => {
      const note = visibleNotes.find((entry) => entry.id === noteId);
      if (!note) {
        return;
      }

      try {
        if (!isBlankNote(noteId)) {
          // Move the note into its organization's Trash (org-aware, lazily
          // creating the Trash when needed) instead of hard-deleting it —
          // matching Explorer.
          const movedNote = await moveToTrash(note);
          if (!movedNote) {
            return;
          }

          // Reflect the move locally so the note leaves the visible list
          // immediately, before the persisted-document subscription re-emits it
          // under Trash.
          mergeNoteSummary(movedNote);
        }
        if (selectedNoteId !== noteId) {
          return;
        }

        // The trashed note was selected; fall back to the next visible note,
        // or a new blank note when nothing else remains.
        const nextNoteId =
          visibleNotes.find((entry) => entry.id !== noteId)?.id ??
          takeDraft().id;
        setSelectedNoteId(nextNoteId);
        selectNoteRoute({ noteId: nextNoteId }, { replace: true });
      } catch (error) {
        appData.util.logError("Failed to move note to trash", error);
      }
    },
    [
      appData.util.logError,
      isBlankNote,
      mergeNoteSummary,
      moveToTrash,
      selectNoteRoute,
      selectedNoteId,
      setSelectedNoteId,
      takeDraft,
      visibleNotes,
    ],
  );
}

/** The engine moves only what it holds, so an unstored note has to stay. */
function useCanDeleteNote(unstoredNotes: ReadonlyArray<DocumentSummary>) {
  return useCallback(
    (noteId: string) => !unstoredNotes.some((note) => note.id === noteId),
    [unstoredNotes],
  );
}

/** Whether the note was listed since it is shown. If not now, it was deleted. */
function useWasListed(noteId: string | null, isListed: boolean): boolean {
  const [seen, setSeen] = useState({ noteId, wasListed: isListed });
  let current = seen;
  if (seen.noteId !== noteId || (isListed && !seen.wasListed)) {
    current = { noteId, wasListed: isListed };
    setSeen(current);
  }
  return current.wasListed;
}

/** The listed notes, and first the blank one if that is shown. */
function useNotesWithShownOne(input: {
  draft: DocumentSummary;
  explicitSelection: ActiveNoteSelection | null;
  isListed: boolean;
  notes: ReadonlyArray<DocumentSummary>;
  shownNoteId: string | null;
}): ReadonlyArray<DocumentSummary> {
  const { draft, explicitSelection, isListed, notes, shownNoteId } = input;
  // The selection itself is a new object in each render.
  const containerId = explicitSelection?.containerId ?? draft.containerId;
  const documentId = explicitSelection?.documentId ?? null;
  const wasListed = useWasListed(shownNoteId, isListed);
  return useMemo(() => {
    const isUnstored = notes.some((note) => note.id === shownNoteId);
    if (shownNoteId === null || wasListed || isUnstored) return notes;
    return [{ ...draft, containerId, documentId, id: shownNoteId }, ...notes];
  }, [containerId, documentId, draft, notes, shownNoteId, wasListed]);
}

/** First the notes with text that is not stored, then the stored ones. */
function useListedNotes(
  unstoredNotes: ReadonlyArray<DocumentSummary>,
  notes: ReadonlyArray<DocumentSummary>,
  isContainerTrashed: (containerId: string | null | undefined) => boolean,
): ReadonlyArray<DocumentSummary> {
  // Notes are listed app-wide by kind, so a note moved to Trash (here or via the
  // Explorer) still comes back from documents.list. Hide trashed notes so
  // "Move to Trash" removes the note from the directory, matching the Explorer.
  return useMemo(
    () => [
      ...unstoredNotes,
      ...notes.filter((note) => !isContainerTrashed(note.containerId)),
    ],
    [isContainerTrashed, notes, unstoredNotes],
  );
}

export function useNotesDirectory({
  autoSelectInitialNote,
  explicitSelection,
  selectNoteRoute,
}: NotesDirectoryInput) {
  const appData = useTearleadsRuntime();
  // The root the engine verified, never the folder a sign-in answer selected.
  const containerId = appData.state.documentContainerId ?? null;
  const explicitNoteId = explicitSelection?.noteId ?? null;
  const { domainScope } = appData.state;
  const engineClient = useIdentityEngineClient();
  const {
    mergeSummary: mergeNoteSummary,
    ready,
    summaries: notes,
  } = useDocumentSummaries({
    documentKind: DEFAULT_DOCUMENT_KIND,
    loadErrorMessage: "Notes: failed to load notes.",
    sortSummaries: compareNoteSummaries,
  });
  const { draft, takeDraft, unstoredNotes } = useNotesDraft({
    containerId,
    notes,
    scope: domainScope,
  });
  const { isContainerTrashed, moveToTrash } = useDocumentTrash();
  const listedNotes = useListedNotes(unstoredNotes, notes, isContainerTrashed);
  const { selectedNoteId, setSelectedNoteId } = useSyncSelectedNote({
    autoSelectInitialNote,
    emptyNoteId: draft.id,
    explicitNoteId,
    notes: listedNotes,
    ready,
    selectNoteRoute,
  });
  useShownDraft(domainScope, draft, selectedNoteId === draft.id);

  useArrivedNote({
    explicitSelection,
    notes,
    ready,
    selectedNoteId,
    selectNoteRoute,
    setSelectedNoteId,
  });

  const visibleNotes = useNotesWithShownOne({
    draft,
    explicitSelection,
    isListed: notes.some((note) => note.id === selectedNoteId),
    notes: listedNotes,
    shownNoteId: ready ? selectedNoteId : null,
  });
  const isBlankNote = useCallback(
    (noteId: string) =>
      engineClient !== null && isOpenEngineDocumentBlank(engineClient, noteId),
    [engineClient],
  );

  const createNote = useCallback(() => {
    const noteId = takeDraft().id;
    if (noteId === selectedNoteId) return;
    setSelectedNoteId(noteId);
    selectNoteRoute({ noteId });
  }, [selectNoteRoute, selectedNoteId, setSelectedNoteId, takeDraft]);

  const selectNote = useCallback(
    (noteId: string) => {
      setSelectedNoteId(noteId);
      selectNoteRoute({ noteId });
    },
    [selectNoteRoute, setSelectedNoteId],
  );

  const canDeleteNote = useCanDeleteNote(unstoredNotes);
  const deleteNote = useDeleteNote({
    isBlankNote,
    mergeNoteSummary,
    moveToTrash,
    selectNoteRoute,
    selectedNoteId,
    setSelectedNoteId,
    takeDraft,
    visibleNotes,
  });

  return {
    canDeleteNote,
    createNote,
    deleteNote,
    isContainerTrashed,
    notes: visibleNotes,
    ready,
    selectedNoteId,
    selectNote,
  };
}
