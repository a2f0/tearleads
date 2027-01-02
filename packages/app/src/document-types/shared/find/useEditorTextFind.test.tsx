import { afterEach, expect, test } from "bun:test";
import {
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { DocumentFind } from "./DocumentFind";
import { useEditorFindBackdrop } from "./useEditorFindBackdrop";
import { useEditorTextFind } from "./useEditorTextFind";

afterEach(cleanup);

function ToolbarButtons() {
  return useWindowTitleBarActions().map((action) => (
    <button key={action.id} onClick={action.onClick} type="button">
      {action.label}
    </button>
  ));
}

function TextDocument({
  enabled,
  isEditing = true,
  text,
}: {
  enabled?: boolean;
  isEditing?: boolean;
  text: string;
}) {
  const containerRef = useRef<HTMLElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const readTextRef = useRef<HTMLElement>(null);
  const find = useEditorTextFind({
    containerRef,
    editorRef,
    enabled,
    isEditing,
    readTextRef,
    ready: true,
    text,
    toolbarActionId: "find",
  });
  const { backdrop, handleScroll } = useEditorFindBackdrop({
    className: "mirror",
    editorRef,
    find,
    text,
  });
  return (
    <section aria-label="Document" ref={containerRef} tabIndex={-1}>
      <DocumentFind find={find} />
      <button type="button">Attach</button>
      {backdrop}
      {isEditing ? (
        <textarea
          aria-label="Text"
          onScroll={handleScroll}
          readOnly
          ref={editorRef}
          value={text}
        />
      ) : text ? (
        <article aria-label="Text" ref={readTextRef} tabIndex={-1}>
          {text}
        </article>
      ) : null}
    </section>
  );
}

function renderText(props: Parameters<typeof TextDocument>[0]) {
  const view = render(
    <WindowMenuProvider>
      <ToolbarButtons />
      <TextDocument {...props} />
    </WindowMenuProvider>,
  );
  return {
    backdrop: () => view.container.querySelector(".document-find-backdrop"),
    openFind: (query: string) => {
      fireEvent.keyDown(view.getByRole("region", { name: "Document" }), {
        key: "f",
        metaKey: true,
      });
      const input = view.getByLabelText("Find text");
      fireEvent.change(input, { target: { value: query } });
      return input;
    },
    view,
  };
}

test("Escape outside the bar and the toolbar button leave the focus and the cursor", () => {
  const { openFind, view } = renderText({ text: "alpha beta alpha" });
  const editor = view.getByLabelText("Text") as HTMLTextAreaElement;
  editor.setSelectionRange(3, 3);
  const attach = view.getByRole("button", { name: "Attach" });

  openFind("beta");
  attach.focus();
  fireEvent.keyDown(attach, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(attach);

  openFind("beta");
  const toolbarFind = view.getByRole("button", { name: "Find" });
  toolbarFind.focus();
  fireEvent.click(toolbarFind);
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(toolbarFind);
  expect(editor.selectionStart).toBe(3);
  expect(editor.selectionEnd).toBe(3);
});

test.each([
  ["the text", "alpha", "Text"],
  ["the document when it has no text", "", "Document"],
])("closing the bar of a read document returns to %s", (_to, text, label) => {
  const { openFind, view } = renderText({ isEditing: false, text });

  fireEvent.keyDown(openFind("alpha"), { key: "Escape" });

  expect(document.activeElement).toBe(view.getByLabelText(label));
});

test("the backdrop marks matches at the editor's scroll position", () => {
  const { backdrop, openFind, view } = renderText({ text: "alpha beta\n" });
  const editor = view.getByLabelText("Text") as HTMLTextAreaElement;

  openFind("gamma");
  expect(backdrop()).toBeNull();

  openFind("beta");
  expect(backdrop()?.querySelector("mark")?.textContent).toBe("beta");
  // A closing line break needs a character after it to take up its line.
  expect(backdrop()?.textContent).toBe("alpha beta\n\u200b");

  editor.scrollTop = 40;
  editor.scrollLeft = 7;
  fireEvent.scroll(editor);
  expect(backdrop()?.scrollTop).toBe(40);
  expect(backdrop()?.scrollLeft).toBe(7);
});

test("a disabled Find neither opens nor adds a toolbar button", () => {
  const { view } = renderText({ enabled: false, text: "alpha" });

  fireEvent.keyDown(view.getByLabelText("Text"), { key: "f", metaKey: true });

  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(view.queryByRole("button", { name: "Find" })).toBeNull();
});
