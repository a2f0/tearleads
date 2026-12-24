import type { DocumentSummary } from "@tearleads/client-sdk";
import {
  useCompactRoutedMode,
  useMiniAppRouteState,
} from "@tearleads/windowing";
import { useDocumentSummaryPrimer } from "../../../stores/documents/useDocumentSummaryPrimer";
import { useCollectionStartupPending } from "../../shared/useCollectionStartupPending";
import {
  type NotesContextMenuModel,
  useNotesContextMenu,
} from "../context-menu/NotesContextMenu";
import { useNotesSidebarPanel } from "../NotesSidebar";
import { formatNotesRouteSegments, parseNotesRouteSegments } from "../routes";
import type {
  ActiveNoteSelection,
  NotesAppProps,
  NotesSetSidebar,
} from "../types";
import { useActiveNoteSelection } from "./useActiveNoteSelection";
import { useExplicitNoteSelection } from "./useExplicitNoteSelection";
import { useNotesDirectory } from "./useNotesDirectory";

interface NotesAppModel {
  activeSelection: ActiveNoteSelection | null;
  contextMenu: NotesContextMenuModel;
  createNote: () => void;
  isContainerTrashed: (containerId: string | null | undefined) => boolean;
  notes: ReadonlyArray<DocumentSummary>;
  primeVisibleNotes: (notes: ReadonlyArray<DocumentSummary>) => void;
  ready: boolean;
  selectedNoteId: string | null;
  selectNote: (noteId: string) => void;
  showCompactListHome: boolean;
}

function useNotesRouteState(props: NotesAppProps) {
  const propSelection = useExplicitNoteSelection(props);
  const { route: routeSelection, setRoute: selectNoteRoute } =
    useMiniAppRouteState<ActiveNoteSelection | null, ActiveNoteSelection>({
      appId: "notes",
      formatRouteSegments: formatNotesRouteSegments,
      localRoute: propSelection,
      parseRouteSegments: parseNotesRouteSegments,
    });

  return { explicitSelection: routeSelection, selectNoteRoute };
}

export function useNotesAppModel(
  props: NotesAppProps,
  setSidebar: NotesSetSidebar,
): NotesAppModel {
  const compactRoutedMode = useCompactRoutedMode();
  const primeVisibleNotes = useDocumentSummaryPrimer();
  const { explicitSelection, selectNoteRoute } = useNotesRouteState(props);
  const {
    canDeleteNote,
    createNote,
    deleteNote,
    isContainerTrashed,
    notes,
    ready: directoryReady,
    selectedNoteId,
    selectNote,
  } = useNotesDirectory({
    autoSelectInitialNote: !compactRoutedMode || explicitSelection !== null,
    explicitSelection,
    selectNoteRoute,
  });
  const startupPending = useCollectionStartupPending(notes.length);
  const ready = directoryReady && !startupPending;
  const activeSelection = useActiveNoteSelection({
    explicitSelection,
    notes,
    selectedNoteId,
  });
  const contextMenu = useNotesContextMenu({ canDeleteNote, deleteNote });

  useNotesSidebarPanel({
    createNote,
    handleAreaContextMenu: contextMenu.handleAreaContextMenu,
    handleNoteContextMenu: contextMenu.handleNoteContextMenu,
    notes,
    primeVisibleNotes,
    ready,
    selectNote,
    selectedNoteId,
    setSidebar,
  });

  return {
    activeSelection,
    contextMenu,
    createNote,
    isContainerTrashed,
    notes,
    primeVisibleNotes,
    ready,
    selectedNoteId,
    selectNote,
    showCompactListHome: compactRoutedMode && explicitSelection === null,
  };
}
