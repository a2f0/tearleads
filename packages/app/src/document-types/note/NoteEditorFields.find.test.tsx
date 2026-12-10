import { afterEach, expect, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import {
  KEYBOARD_PANE_HOST_ATTR,
  WindowMenuProvider,
  WindowToolBar,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import { SuppressDocumentFind } from "../shared/find/DocumentFindScope";
import { NoteEditorFields } from "./NoteEditorFields";

afterEach(cleanup);

function noop() {
  return undefined;
}

type NoteEditorFieldsProps = Parameters<typeof NoteEditorFields>[0];

function buildNote(overrides: Partial<NoteEditorFieldsProps> = {}) {
  const props: NoteEditorFieldsProps = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: true,
    dragActive: false,
    fileInputId: "note-find-file-input",
    fileInputRef: createRef<HTMLInputElement>(),
    handleDownloadAttachment: noop,
    handleDragEnter: noop,
    handleDragLeave: noop,
    handleDragOver: noop,
    handleDrop: noop,
    handleRemoveAttachment: noop,
    handleSelectedFiles: noop,
    imageUrlBySlotId: {},
    ready: true,
    readOnly: false,
    setText: noop,
    syncing: false,
    text: "Alpha beta alpha gamma ALPHA",
    ...overrides,
  };
  return <NoteEditorFields {...props} />;
}

test("opens Find on Cmd+F, highlights matches in textarea backdrop, steps matches, and selects match on Escape", () => {
  const view = render(buildNote());
  const editor = view.getByLabelText("Notes editor") as HTMLTextAreaElement;

  fireEvent.keyDown(editor, { key: "f", metaKey: true });

  const input = view.getByLabelText("Find text") as HTMLInputElement;
  expect(document.activeElement).toBe(input);

  fireEvent.change(input, { target: { value: "alpha" } });
  expect(view.getByText("1 of 3")).toBeTruthy();

  const marks = () =>
    Array.from(
      view.container.querySelectorAll<HTMLElement>(
        ".note-document-editor--backdrop mark",
      ),
    );
  expect(marks()).toHaveLength(3);
  expect(marks()[0]?.getAttribute("data-find-active")).toBe("true");

  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByText("2 of 3")).toBeTruthy();
  expect(marks()[1]?.getAttribute("data-find-active")).toBe("true");

  // Match case narrows to the exact lowercase occurrence, then uppercase only.
  fireEvent.click(view.getByRole("button", { name: "Match case" }));
  expect(view.getByText("1 of 1")).toBeTruthy();
  fireEvent.change(input, { target: { value: "aLpHa" } });
  expect(view.getByText("No matches")).toBeTruthy();
  fireEvent.change(input, { target: { value: "ALPHA" } });
  expect(view.getByText("1 of 1")).toBeTruthy();

  // Closing with Escape focuses the editor and selects the active match.
  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(23);
  expect(editor.selectionEnd).toBe(28);
});

test("prefills Find from selected editor text on Ctrl+F and keeps typed query on repeat Cmd+F", () => {
  const view = render(buildNote({ text: "hello world hello" }));
  const editor = view.getByLabelText("Notes editor") as HTMLTextAreaElement;
  editor.focus();
  editor.setSelectionRange(6, 11);

  fireEvent.keyDown(editor, { ctrlKey: true, key: "f" });

  const input = view.getByLabelText("Find text") as HTMLInputElement;
  expect(input.value).toBe("world");
  expect(view.getByText("1 of 1")).toBeTruthy();

  // Pressing Cmd+F again from the find bar keeps the user's new query instead
  // of re-reading the unfocused textarea's stale selection.
  fireEvent.change(input, { target: { value: "hello" } });
  fireEvent.keyDown(input, { key: "f", metaKey: true });
  expect(input.value).toBe("hello");
  expect(view.getByText("1 of 2")).toBeTruthy();
});

test("highlights matches directly in read-only notes", () => {
  const view = render(
    buildNote({
      readOnly: true,
      text: "First line\nSecond line\nThird LINE",
    }),
  );

  const article = view.getByLabelText("Note (read only)");
  fireEvent.keyDown(article, { key: "f", metaKey: true });

  const input = view.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "line" } });

  expect(view.getByText("1 of 3")).toBeTruthy();
  const marks = article.querySelectorAll("mark");
  expect(marks).toHaveLength(3);
  expect(marks[0]?.getAttribute("data-find-active")).toBe("true");

  fireEvent.click(view.getByRole("button", { name: "Previous match" }));
  expect(view.getByText("3 of 3")).toBeTruthy();
  expect(marks[2]?.getAttribute("data-find-active")).toBe("true");

  // Closing Find on a read-only note returns focus to the article body.
  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(article);
});

test("recomputes matches on live text updates without losing approximate match position", () => {
  const view = render(buildNote({ text: "foo one foo two foo" }));
  const editor = view.getByLabelText("Notes editor");
  fireEvent.keyDown(editor, { key: "f", metaKey: true });
  const input = view.getByLabelText("Find text");
  fireEvent.change(input, { target: { value: "foo" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByText("2 of 3")).toBeTruthy();

  // Remote edit removes the middle occurrence while Find stays open.
  view.rerender(buildNote({ text: "foo one bar two foo" }));
  expect(view.getByText("2 of 2")).toBeTruthy();
});

test("closes Find when switching to a different note document and registers toolbar Find toggle", async () => {
  const first = {} as DocumentStore;
  const second = {} as DocumentStore;
  const view = render(
    <WindowMenuProvider>
      <WindowToolBar />
      <DocumentContext.Provider value={first}>
        {buildNote({ text: "first note text" })}
      </DocumentContext.Provider>
    </WindowMenuProvider>,
  );

  const findButton = await waitFor(() =>
    view.getByRole("button", { name: "Find" }),
  );
  expect(findButton.getAttribute("aria-pressed")).toBe("false");

  fireEvent.click(findButton);
  expect(findButton.getAttribute("aria-pressed")).toBe("true");
  expect(view.getByLabelText("Find text")).toBeTruthy();

  view.rerender(
    <WindowMenuProvider>
      <WindowToolBar />
      <DocumentContext.Provider value={second}>
        {buildNote({ text: "second note text" })}
      </DocumentContext.Provider>
    </WindowMenuProvider>,
  );

  await waitFor(() => {
    expect(view.queryByLabelText("Find text")).toBeNull();
  });
  const editor = view.getByLabelText("Notes editor") as HTMLTextAreaElement;
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe("second note text".length);
  expect(editor.selectionEnd).toBe("second note text".length);
});

test("suppresses Find for embedded note previews sharing a pane host", async () => {
  const view = render(
    <WindowMenuProvider>
      <section {...{ [KEYBOARD_PANE_HOST_ATTR]: "true" }}>
        <WindowToolBar />
        <SuppressDocumentFind>
          {buildNote({ readOnly: true, text: "preview one" })}
          {buildNote({ readOnly: true, text: "preview two" })}
        </SuppressDocumentFind>
      </section>
    </WindowMenuProvider>,
  );

  expect(view.queryByRole("button", { name: "Find" })).toBeNull();
  fireEvent.keyDown(view.getAllByLabelText("Note (read only)")[0] as Node, {
    key: "f",
    metaKey: true,
  });
  expect(view.queryByLabelText("Find text")).toBeNull();
});

test("targets only the focused note when two enabled editors share one pane host", () => {
  const view = render(
    <section {...{ [KEYBOARD_PANE_HOST_ATTR]: "true" }}>
      {buildNote({ text: "first pane note" })}
      {buildNote({ text: "second pane note" })}
    </section>,
  );

  const editors = view.getAllByLabelText("Notes editor");
  const secondEditor = editors[1];
  expect(secondEditor).toBeTruthy();
  if (!secondEditor) {
    return;
  }

  fireEvent.keyDown(secondEditor, { key: "f", metaKey: true });
  expect(view.getAllByLabelText("Find text")).toHaveLength(1);
});

test("pressing Escape inside the editor closes Find without moving the caret or selecting the match", () => {
  const view = render(buildNote({ text: "alpha beta gamma alpha" }));
  const editor = view.getByLabelText("Notes editor") as HTMLTextAreaElement;

  fireEvent.keyDown(editor, { key: "f", metaKey: true });
  const input = view.getByLabelText("Find text");
  fireEvent.change(input, { target: { value: "alpha" } });
  expect(view.getByText("1 of 2")).toBeTruthy();

  // User returns to the editor to keep typing at offset 8, then dismisses Find.
  editor.focus();
  editor.setSelectionRange(8, 8);
  fireEvent.keyDown(editor, { key: "Escape" });

  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(8);
  expect(editor.selectionEnd).toBe(8);
});

test("pressing Escape on a Find bar button restores editor focus, and clicking Close preserves caret", () => {
  const view = render(buildNote({ text: "alpha beta alpha" }));
  const editor = view.getByLabelText("Notes editor") as HTMLTextAreaElement;

  fireEvent.keyDown(editor, { key: "f", metaKey: true });
  const input = view.getByLabelText("Find text");
  fireEvent.change(input, { target: { value: "alpha" } });

  const caseButton = view.getByRole("button", { name: "Match case" });
  caseButton.focus();
  fireEvent.keyDown(caseButton, { key: "Escape" });

  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(0);
  expect(editor.selectionEnd).toBe(5);

  // Move caret, reopen Find, and close via the X button: restores focus without
  // overwriting the user's cursor with a match selection.
  editor.setSelectionRange(7, 7);
  fireEvent.keyDown(editor, { key: "f", metaKey: true });
  fireEvent.click(view.getByRole("button", { name: "Close find" }));
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(7);
  expect(editor.selectionEnd).toBe(7);
});
