import { afterEach, expect, test } from "bun:test";
import type { JsonFileDocumentFields } from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { JsonFileFields } from "./JsonFileDocument";

afterEach(cleanup);

const jsonFields: JsonFileDocumentFields = { fileName: "config.json" };
const sampleJson =
  '{\n  "alpha": 1,\n  "beta": "ALPHA",\n  "gamma": "alpha"\n}';

function renderJson(
  overrides: Partial<Parameters<typeof JsonFileFields>[0]> = {},
) {
  return render(
    <JsonFileFields
      contentInputId="json-find-content"
      fields={jsonFields}
      fileNameInputId="json-find-name"
      onChangeFields={() => undefined}
      onChangeText={() => undefined}
      onToggleEditing={() => undefined}
      ready
      text={sampleJson}
      {...overrides}
    />,
  );
}

test("highlights and steps matches inside read-mode JSON content and restores focus on Escape", () => {
  const view = renderJson();
  const pre = view.container.querySelector<HTMLPreElement>(
    ".json-file-content-view",
  );
  expect(pre).not.toBeNull();
  if (!pre) {
    return;
  }

  fireEvent.keyDown(pre, { key: "f", metaKey: true });
  const input = view.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "alpha" } });
  expect(view.getByText("1 of 3")).toBeTruthy();

  const marks = pre.querySelectorAll("mark");
  expect(marks).toHaveLength(3);
  expect(marks[0]?.getAttribute("data-find-active")).toBe("true");

  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByText("2 of 3")).toBeTruthy();
  expect(marks[1]?.getAttribute("data-find-active")).toBe("true");

  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(pre);
});

test("searches live draft text in edit mode with backdrop highlights and safe Escape handling", () => {
  const view = renderJson({ isEditing: true });
  const editor = view.getByLabelText("JSON content") as HTMLTextAreaElement;

  // Type a new match that has not yet been committed past the 250ms debounce.
  fireEvent.change(editor, {
    target: { value: '{"draftKey": "needle", "other": "needle"}' },
  });
  editor.focus();
  editor.setSelectionRange(14, 20);

  fireEvent.keyDown(editor, { ctrlKey: true, key: "f" });
  const input = view.getByLabelText("Find text") as HTMLInputElement;
  expect(input.value).toBe("needle");
  expect(view.getByText("1 of 2")).toBeTruthy();

  const marks = view.container.querySelectorAll(
    ".json-file-content-backdrop mark",
  );
  expect(marks).toHaveLength(2);

  // Escape from the Find bar selects the active match inside the textarea.
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(document.activeElement).toBe(editor);
  expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe(
    "needle",
  );
  expect(editor.selectionStart).toBe(33);

  // Reopen Find, move caret inside the textarea, and press Escape in the
  // textarea: the caret must stay where the user put it.
  fireEvent.keyDown(editor, { key: "f", metaKey: true });
  editor.focus();
  editor.setSelectionRange(4, 4);
  fireEvent.keyDown(editor, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(editor.selectionStart).toBe(4);
  expect(editor.selectionEnd).toBe(4);
});

test("registers a toolbar Find toggle alongside Edit for JSON files", async () => {
  const view = render(
    <WindowMenuProvider>
      <WindowToolBar />
      <JsonFileFields
        contentInputId="json-toolbar-content"
        fields={jsonFields}
        fileNameInputId="json-toolbar-name"
        onChangeFields={() => undefined}
        onChangeText={() => undefined}
        onToggleEditing={() => undefined}
        ready
        text={sampleJson}
      />
    </WindowMenuProvider>,
  );

  const findButton = await waitFor(() =>
    view.getByRole("button", { name: "Find" }),
  );
  expect(findButton.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(findButton);
  expect(findButton.getAttribute("aria-pressed")).toBe("true");
  expect(view.getByLabelText("Find text")).toBeTruthy();
});

test("flushes pending debounced draft text when leaving edit mode before 250ms", () => {
  const committed: string[] = [];
  const view = render(
    <JsonFileFields
      contentInputId="json-flush-content"
      fields={jsonFields}
      fileNameInputId="json-flush-name"
      isEditing
      onChangeFields={() => undefined}
      onChangeText={(value) => committed.push(value)}
      onToggleEditing={() => undefined}
      ready
      text={sampleJson}
    />,
  );

  fireEvent.change(view.getByLabelText("JSON content"), {
    target: { value: '{"flushed": true}' },
  });
  expect(committed).toEqual([]);

  view.rerender(
    <JsonFileFields
      contentInputId="json-flush-content"
      fields={jsonFields}
      fileNameInputId="json-flush-name"
      isEditing={false}
      onChangeFields={() => undefined}
      onChangeText={(value) => committed.push(value)}
      onToggleEditing={() => undefined}
      ready
      text={sampleJson}
    />,
  );
  expect(committed).toEqual(['{"flushed": true}']);
});
