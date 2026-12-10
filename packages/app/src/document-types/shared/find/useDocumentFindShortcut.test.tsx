import { afterEach, expect, test } from "bun:test";
import { KEYBOARD_PANE_HOST_ATTR } from "@tearleads/windowing";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { useDocumentFindShortcut } from "./useDocumentFindShortcut";

afterEach(cleanup);

function ShortcutPane(props: {
  readonly id: string;
  readonly isOpen?: boolean;
  readonly log: string[];
  readonly selection?: string | null;
  readonly zIndex?: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  useDocumentFindShortcut({
    containerRef,
    getSelectedText: () => props.selection ?? null,
    isOpen: props.isOpen ?? false,
    onClose: () => props.log.push(`${props.id}:close`),
    onNext: () => props.log.push(`${props.id}:next`),
    onOpen: (query) => props.log.push(`${props.id}:open:${query ?? ""}`),
    onPrevious: () => props.log.push(`${props.id}:prev`),
  });

  return (
    <section
      data-testid={`host-${props.id}`}
      style={props.zIndex === undefined ? undefined : { zIndex: props.zIndex }}
      {...{ [KEYBOARD_PANE_HOST_ATTR]: "true" }}
    >
      <div ref={containerRef}>
        <button data-testid={`btn-${props.id}`} type="button">
          {props.id}
        </button>
      </div>
    </section>
  );
}

test("scopes Cmd+F to the focused pane host when multiple windows are mounted", () => {
  const log: string[] = [];
  const view = render(
    <div>
      <ShortcutPane id="left" log={log} selection="picked" zIndex={10} />
      <ShortcutPane id="right" log={log} zIndex={20} />
    </div>,
  );

  fireEvent.keyDown(view.getByTestId("btn-left"), {
    key: "f",
    metaKey: true,
  });
  expect(log).toEqual(["left:open:picked"]);

  // Unfocused Cmd+F on document.body routes to the topmost pane host (zIndex 20).
  fireEvent.keyDown(document.body, { ctrlKey: true, key: "f" });
  expect(log).toEqual(["left:open:picked", "right:open:"]);
});

test("blocks document find behind a global or same-window modal, but not a modal in another window", () => {
  const log: string[] = [];
  const view = render(
    <div>
      <ShortcutPane id="note" isOpen log={log} zIndex={10} />
      <div aria-modal="true" role="dialog">
        <button data-testid="modal-btn" type="button">
          OK
        </button>
      </div>
    </div>,
  );

  fireEvent.keyDown(view.getByTestId("btn-note"), {
    key: "f",
    metaKey: true,
  });
  fireEvent.keyDown(view.getByTestId("btn-note"), { key: "Escape" });
  expect(log).toEqual([]);

  cleanup();
  const multiWindowLog: string[] = [];
  const multiView = render(
    <div>
      <section
        style={{ zIndex: 10 }}
        {...{ [KEYBOARD_PANE_HOST_ATTR]: "true" }}
      >
        <div aria-modal="true" role="dialog">
          Other window modal
        </div>
      </section>
      <ShortcutPane id="active" log={multiWindowLog} zIndex={20} />
    </div>,
  );

  fireEvent.keyDown(multiView.getByTestId("btn-active"), {
    key: "f",
    metaKey: true,
  });
  expect(multiWindowLog).toEqual(["active:open:"]);
});

test("supports Cmd+G, Shift+Cmd+G, F3, and Escape while find is open", () => {
  const log: string[] = [];
  const view = render(<ShortcutPane id="doc" isOpen log={log} zIndex={10} />);
  const button = view.getByTestId("btn-doc");

  fireEvent.keyDown(button, { key: "g", metaKey: true });
  fireEvent.keyDown(button, { key: "g", metaKey: true, shiftKey: true });
  fireEvent.keyDown(button, { key: "F3" });
  fireEvent.keyDown(button, { key: "F3", shiftKey: true });
  fireEvent.keyDown(button, { key: "Escape" });

  expect(log).toEqual([
    "doc:next",
    "doc:prev",
    "doc:next",
    "doc:prev",
    "doc:close",
  ]);
});

test("matches physical KeyF/KeyG codes on non-Latin layouts without hijacking Dvorak/Colemak", () => {
  const log: string[] = [];
  const view = render(<ShortcutPane id="intl" isOpen log={log} zIndex={10} />);
  const button = view.getByTestId("btn-intl");

  fireEvent.keyDown(button, { code: "KeyF", key: "а", metaKey: true });
  fireEvent.keyDown(button, { code: "KeyG", key: "п", metaKey: true });
  fireEvent.keyDown(button, {
    code: "KeyG",
    key: "П",
    metaKey: true,
    shiftKey: true,
  });
  // Dvorak maps physical KeyF -> "u" and KeyG -> "i"; must not hijack them.
  fireEvent.keyDown(button, { code: "KeyF", key: "u", metaKey: true });
  fireEvent.keyDown(button, { code: "KeyG", key: "i", metaKey: true });

  expect(log).toEqual(["intl:open:", "intl:next", "intl:prev"]);
});
