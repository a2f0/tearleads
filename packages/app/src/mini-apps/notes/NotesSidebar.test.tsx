import { afterEach, expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useState,
} from "react";
import { NOTES_LABELS } from "./labels";
import { NotesListHome, useNotesSidebarPanel } from "./NotesSidebar";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-navigation-mode");
});

const noop = () => {};

function NotesSidebarHarness(props: {
  onNoteContextMenu: (noteId: string) => void;
  selectNote: (noteId: string) => void;
}) {
  const { onNoteContextMenu, selectNote } = props;
  const [sidebar, setSidebar] = useState<ReactNode>(null);
  // Stable callbacks: the sidebar re-registers whenever a prop changes.
  const handleNoteContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>, noteId: string) => {
      event.preventDefault();
      onNoteContextMenu(noteId);
    },
    [onNoteContextMenu],
  );
  useNotesSidebarPanel({
    createNote: noop,
    handleAreaContextMenu: noop,
    handleNoteContextMenu,
    notes,
    ready: true,
    selectedNoteId: null,
    selectNote,
    setSidebar,
  });
  return <div>{sidebar}</div>;
}

const notes: DocumentSummary[] = [
  {
    containerId: "notes-container",
    createdAt: "2026-07-05T12:00:00.000Z",
    documentId: null,
    documentKind: "note",
    id: "note-1",
    title: "Trip plan",
    updatedAt: "2026-07-06T12:00:00.000Z",
  },
];

test("notes list home shows note metadata and drills into a note", () => {
  const selectedNoteIds: string[] = [];
  const view = render(
    <NotesListHome
      createNote={() => {}}
      handleAreaContextMenu={(event) => event.preventDefault()}
      handleNoteContextMenu={(event) => event.preventDefault()}
      notes={notes}
      ready
      selectedNoteId={null}
      selectNote={(noteId) => selectedNoteIds.push(noteId)}
    />,
  );

  const noteRowButton = view
    .getAllByRole("button", { name: /Trip plan/ })
    .find((button) => button.classList.contains("mini-app-row--button"));
  expect(noteRowButton).toBeTruthy();
  expect(view.getByText(/^Modified /)).toBeTruthy();

  fireEvent.click(noteRowButton as HTMLElement);

  expect(selectedNoteIds).toEqual(["note-1"]);
});

test("notes list home offers an empty-state tile that creates the first note", () => {
  let created = 0;
  let areaMenus = 0;
  const view = render(
    <NotesListHome
      createNote={() => {
        created += 1;
      }}
      handleAreaContextMenu={(event) => {
        event.preventDefault();
        areaMenus += 1;
      }}
      handleNoteContextMenu={(event) => event.preventDefault()}
      notes={[]}
      ready
      selectedNoteId={null}
      selectNote={() => {}}
    />,
  );

  const emptyTile = view.getByRole("button", {
    name: NOTES_LABELS.sidebarEmptyCreate,
  });
  // The roomy list home has room for the full sentence rather than the rail's
  // action-only label.
  expect(emptyTile.textContent).toBe(NOTES_LABELS.sidebarEmptyCreate);

  fireEvent.click(emptyTile);

  expect(created).toBe(1);

  // The tile covers the whole empty area, so it must not swallow the area
  // context menu the surrounding surface would otherwise open.
  fireEvent.contextMenu(emptyTile);

  expect(areaMenus).toBe(1);
});

test("notes list home shows loading rather than the empty tile before notes load", () => {
  const view = render(
    <NotesListHome
      createNote={() => {}}
      handleAreaContextMenu={(event) => event.preventDefault()}
      handleNoteContextMenu={(event) => event.preventDefault()}
      notes={[]}
      ready={false}
      selectedNoteId={null}
      selectNote={() => {}}
    />,
  );

  expect(
    view.queryByRole("button", { name: NOTES_LABELS.sidebarEmptyCreate }),
  ).toBeNull();
  expect(
    view.getByRole("heading", { name: NOTES_LABELS.emptyStateLoading }),
  ).toBeTruthy();
});

test("notes list home renders only visible virtual rows as the list scrolls", () => {
  const template = notes[0];
  if (!template) throw new Error("Missing note fixture");
  const directory = Array.from({ length: 1000 }, (_, index) => ({
    ...template,
    id: `note-${index}`,
    documentId: `remote-${index}`,
    title: `Note ${index}`,
  }));
  const props = {
    createNote: () => {},
    handleAreaContextMenu: () => {},
    handleNoteContextMenu: () => {},
    notes: directory,
    selectedNoteId: null,
    selectNote: () => {},
  };
  const view = render(<NotesListHome {...props} ready />);
  expect(view.getByText("Note 0")).toBeTruthy();
  expect(view.queryByText("Note 100")).toBeNull();
  const frame = view.container.querySelector<HTMLElement>(
    ".mini-app-virtual-list-frame",
  );
  if (!frame) throw new Error("Missing virtual list frame");
  fireEvent.scroll(frame, { target: { scrollTop: 48 * 100 } });
  expect(view.getByText("Note 100")).toBeTruthy();
  expect(view.queryByText("Note 0")).toBeNull();
});

for (const mode of ["windowed", "routed"] as const) {
  test(`notes sidebar rows carry a kebab that opens the row menu (${mode})`, async () => {
    document.documentElement.setAttribute("data-navigation-mode", mode);
    const openedNoteIds: string[] = [];
    const selectedNoteIds: string[] = [];
    const onNoteContextMenu = (noteId: string) => {
      openedNoteIds.push(noteId);
    };
    const selectNote = (noteId: string) => {
      selectedNoteIds.push(noteId);
    };
    const view = render(
      <NotesSidebarHarness
        onNoteContextMenu={onNoteContextMenu}
        selectNote={selectNote}
      />,
    );

    fireEvent.click(
      await view.findByRole("button", { name: "Actions for Trip plan" }),
    );

    expect(openedNoteIds).toEqual(["note-1"]);
    expect(selectedNoteIds).toEqual([]);
  });
}
