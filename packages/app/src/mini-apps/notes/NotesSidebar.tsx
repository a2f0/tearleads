import {
  DEFAULT_DOCUMENT_KIND,
  type DocumentSummary,
  getUntitledDocumentTitle,
} from "@tearleads/client-sdk";
import { focusSiblingPane } from "@tearleads/windowing";
import { type KeyboardEvent, type MouseEvent, useEffect } from "react";
import { AccountBootstrapLoadingPanel } from "../../components/identity/AccountBootstrapLoadingPanel";
import { useKeyboardListNavigation } from "../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppSidebar,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import {
  MiniAppRowButton,
  MiniAppRowStack,
  MiniAppRowText,
} from "../../components/mini-app/rows/MiniAppRow";
import {
  MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT,
  MINI_APP_VIRTUAL_SIDEBAR_ROW_HEIGHT,
  MiniAppVirtualList,
  MiniAppVirtualListFrame,
  MiniAppVirtualListRow,
  useMiniAppVirtualRows,
} from "../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../components/shared/classNames";
import { formatMiniAppDateTime } from "../../utils/formatMiniAppDate";
import {
  createAreaContextMenuHandler,
  type MiniAppListPresentation,
  MiniAppRowActionsKebab,
  useMiniAppSidebarPanel,
} from "../shared/list-panel/MiniAppListPanel";
import { NOTES_LABELS } from "./labels";
import { NotesEmptyTile } from "./NotesEmptyTile";
import type { NotesSetSidebar } from "./types";

const NOTES_ROW_SELECTOR = ".mini-app-row";

interface NotesSidebarProps {
  createNote: () => void;
  handleAreaContextMenu: (event: MouseEvent<HTMLElement>) => void;
  handleNoteContextMenu: (
    event: MouseEvent<HTMLElement>,
    noteId: string,
  ) => void;
  notes: ReadonlyArray<DocumentSummary>;
  primeVisibleNotes: (notes: ReadonlyArray<DocumentSummary>) => void;
  ready: boolean;
  selectNote: (noteId: string) => void;
  selectedNoteId: string | null;
}

interface NotesListProps extends NotesSidebarProps, MiniAppListPresentation {
  // Give the empty-state tile its full sentence. Only the wide list home has
  // room; the sidebar rail (160px by default) truncates it mid-word.
  showFullLabel?: boolean | undefined;
}

function getNoteTitle(note: DocumentSummary): string {
  return note.title.trim() || getUntitledDocumentTitle(DEFAULT_DOCUMENT_KIND);
}

function getNoteModifiedLabel(note: DocumentSummary): string {
  return `${NOTES_LABELS.modifiedPrefix} ${formatMiniAppDateTime(
    note.updatedAt,
  )}`;
}

function handleNotesSidebarArrowRight(
  event: KeyboardEvent<HTMLElement>,
): boolean {
  if (
    event.key === "ArrowRight" &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.currentTarget.closest('[data-keyboard-pane="sidebar"]') !== null &&
    focusSiblingPane(event.currentTarget, "content")
  ) {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  return false;
}

function NotesList({
  bleed = false,
  createNote,
  divided = false,
  handleAreaContextMenu,
  handleNoteContextMenu,
  notes,
  primeVisibleNotes,
  ready,
  rowHeight = MINI_APP_VIRTUAL_SIDEBAR_ROW_HEIGHT,
  selectNote,
  selectedNoteId,
  showFullLabel = false,
  showMetadata = false,
}: NotesListProps) {
  const virtualNotes = useMiniAppVirtualRows({
    rowHeight,
    rows: notes,
  });
  const keyboard = useKeyboardListNavigation({
    defaultActiveKey: selectedNoteId,
    frame: virtualNotes.frame,
    getItemKey: (note) => note.id,
    items: virtualNotes.rows,
    offset: virtualNotes.offset,
    primary: true,
    rowHeight,
    stickyHeaderSelector: undefined,
    totalCount: virtualNotes.totalCount,
  });
  useEffect(() => {
    if (ready) primeVisibleNotes(virtualNotes.rows);
  }, [primeVisibleNotes, ready, virtualNotes.rows]);

  if (!ready) {
    return bleed ? (
      <AccountBootstrapLoadingPanel
        description={NOTES_LABELS.loadingDescription}
        title={NOTES_LABELS.emptyStateLoading}
      />
    ) : (
      <MiniAppStatus busy className="notes-sidebar-status">
        {NOTES_LABELS.emptyStateLoading}
      </MiniAppStatus>
    );
  }
  if (notes.length === 0) {
    return (
      <NotesEmptyTile
        createNote={createNote}
        onContextMenu={handleAreaContextMenu}
        rowHeight={rowHeight}
        showFullLabel={showFullLabel}
      />
    );
  }

  return (
    <MiniAppVirtualListFrame
      className={classNames(
        bleed && "mini-app-virtual-list-frame--bleed",
        bleed && "mini-app-virtual-list-frame--bleed-block-end",
      )}
      ref={virtualNotes.frameRef}
      rowHeight={rowHeight}
    >
      <MiniAppVirtualList
        {...keyboard.containerProps}
        bottomPadding={virtualNotes.bottomPadding}
        className={divided ? "mini-app-virtual-list--divided" : undefined}
        ref={keyboard.setContainerNode}
        topPadding={virtualNotes.topPadding}
      >
        {virtualNotes.rows.map((note, localIndex) => {
          const title = getNoteTitle(note);
          return (
            <MiniAppVirtualListRow
              className="mini-app-virtual-list-row--actions"
              key={note.id}
            >
              <MiniAppRowButton
                {...keyboard.getItemProps({
                  index: virtualNotes.offset + localIndex,
                  key: note.id,
                  onActivate: () => selectNote(note.id),
                  onUnhandledKeyDown: handleNotesSidebarArrowRight,
                })}
                onClick={() => selectNote(note.id)}
                onContextMenu={(event) => handleNoteContextMenu(event, note.id)}
                selected={selectedNoteId === note.id}
              >
                {showMetadata ? (
                  <MiniAppRowStack>
                    <MiniAppRowText>{title}</MiniAppRowText>
                    <MiniAppRowText muted>
                      {getNoteModifiedLabel(note)}
                    </MiniAppRowText>
                  </MiniAppRowStack>
                ) : (
                  <MiniAppRowText>{title}</MiniAppRowText>
                )}
              </MiniAppRowButton>
              <MiniAppRowActionsKebab
                openContextMenu={(event) =>
                  handleNoteContextMenu(event, note.id)
                }
                rowName={title}
                tabIndex={-1}
              />
            </MiniAppVirtualListRow>
          );
        })}
      </MiniAppVirtualList>
    </MiniAppVirtualListFrame>
  );
}

export function NotesListHome(props: NotesSidebarProps) {
  return (
    <section
      aria-label="Notes list"
      className="notes-list-home"
      onContextMenu={createAreaContextMenuHandler(
        NOTES_ROW_SELECTOR,
        props.handleAreaContextMenu,
      )}
    >
      <NotesList
        {...props}
        bleed
        divided
        rowHeight={MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT}
        showFullLabel
        showMetadata
      />
    </section>
  );
}

function NotesSidebar(props: NotesSidebarProps) {
  return (
    <MiniAppSidebar
      className="mini-app-sidebar--virtual"
      onContextMenu={createAreaContextMenuHandler(
        NOTES_ROW_SELECTOR,
        props.handleAreaContextMenu,
      )}
    >
      <NotesList {...props} />
    </MiniAppSidebar>
  );
}

export function useNotesSidebarPanel(
  params: NotesSidebarProps & { setSidebar: NotesSetSidebar },
) {
  const { setSidebar, ...props } = params;
  useMiniAppSidebarPanel({ Sidebar: NotesSidebar, props, setSidebar });
}
