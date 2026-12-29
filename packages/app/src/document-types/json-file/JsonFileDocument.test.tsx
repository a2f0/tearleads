import { afterEach, expect, test } from "bun:test";
import type { JsonFileDocumentFields } from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import { JsonFileFields } from "./JsonFileDocument";

afterEach(cleanup);

const jsonFields: JsonFileDocumentFields = {
  fileName: "config.json",
};
const jsonText = '{\n  "enabled": true\n}';

function buildJsonFileFields(
  overrides: Partial<Parameters<typeof JsonFileFields>[0]> = {},
) {
  return (
    <JsonFileFields
      contentInputId="json-content"
      fields={jsonFields}
      fileNameInputId="json-file-name"
      onChangeFields={() => undefined}
      onChangeText={() => undefined}
      onToggleEditing={() => undefined}
      ready
      text={jsonText}
      {...overrides}
    />
  );
}

function renderJsonFileFields(
  overrides: Partial<Parameters<typeof JsonFileFields>[0]> = {},
) {
  return render(buildJsonFileFields(overrides));
}

test("read mode shows the file name and raw JSON without editable inputs", () => {
  const view = renderJsonFileFields();

  expect(view.getByText("config.json")).toBeTruthy();
  expect(
    view.container.querySelector(".json-file-content-view")?.textContent,
  ).toBe(jsonText);
  expect(view.queryByLabelText("JSON file name")).toBeNull();
  expect(view.queryByLabelText("JSON content")).toBeNull();
});

test("read mode tolerates missing loading values", () => {
  const view = renderJsonFileFields({
    fields: { fileName: undefined as unknown as string },
    text: undefined,
  });

  expect(view.getByText("No JSON content")).toBeTruthy();
  expect(view.queryByLabelText("JSON file name")).toBeNull();
  expect(view.queryByLabelText("JSON content")).toBeNull();
});

test("edit mode renames the JSON file without changing content", () => {
  const fieldPatches: Array<Record<string, string>> = [];
  const textChanges: string[] = [];
  const view = renderJsonFileFields({
    isEditing: true,
    onChangeFields: (patch) => fieldPatches.push(patch),
    onChangeText: (value) => textChanges.push(value),
  });

  const nameInput = view.getByLabelText("JSON file name");
  fireEvent.change(nameInput, { target: { value: "renamed.json" } });

  expect(fieldPatches).toEqual([{ fileName: "renamed.json" }]);
  expect(textChanges).toEqual([]);
  expect(
    (view.getByLabelText("JSON content") as HTMLTextAreaElement).value,
  ).toBe(jsonText);
});

test("edit mode updates raw JSON content independently", () => {
  const fieldPatches: Array<Record<string, string>> = [];
  const textChanges: string[] = [];
  const view = renderJsonFileFields({
    isEditing: true,
    onChangeFields: (patch) => fieldPatches.push(patch),
    onChangeText: (value) => textChanges.push(value),
  });

  const contentInput = view.getByLabelText("JSON content");
  fireEvent.change(contentInput, {
    target: { value: '{"renamed":true}' },
  });

  expect(fieldPatches).toEqual([]);
  expect(textChanges).toEqual([]);
  expect((contentInput as HTMLTextAreaElement).value).toBe('{"renamed":true}');

  fireEvent.blur(contentInput);

  expect(textChanges).toEqual(['{"renamed":true}']);
});

test("edit toggle lives in the toolbar, not the document body", () => {
  let toggles = 0;
  const view = render(
    <WithWindowToolbar>
      <JsonFileFields
        contentInputId="json-content"
        fields={jsonFields}
        fileNameInputId="json-file-name"
        isEditing={false}
        onChangeFields={() => undefined}
        onChangeText={() => undefined}
        onToggleEditing={() => {
          toggles += 1;
        }}
        ready
        text={jsonText}
      />
    </WithWindowToolbar>,
  );

  expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Toolbar Edit" }));

  expect(toggles).toBe(1);
});

test("toolbar edit action reads Done while editing", () => {
  const view = render(
    <WithWindowToolbar>
      <JsonFileFields
        contentInputId="json-content"
        fields={jsonFields}
        fileNameInputId="json-file-name"
        isEditing
        onChangeFields={() => undefined}
        onChangeText={() => undefined}
        onToggleEditing={() => undefined}
        ready
        text={jsonText}
      />
    </WithWindowToolbar>,
  );

  expect(view.getByRole("button", { name: "Toolbar Done" })).toBeTruthy();
});

test("compact read mode omits redundant File Name and Content chrome and keeps Find working", () => {
  const view = renderJsonFileFields({ compactLayout: true });
  const root = view.container.querySelector<HTMLElement>(
    ".json-file-document--compact",
  );
  expect(root).not.toBeNull();
  expect(view.queryByText("File Name")).toBeNull();
  expect(view.queryByText("config.json")).toBeNull();
  expect(view.queryByText("Content")).toBeNull();
  expect(
    view.container.querySelector(".json-file-content-view")?.textContent,
  ).toBe(jsonText);

  if (root) {
    fireEvent.keyDown(root, { key: "f", metaKey: true });
    fireEvent.change(view.getByLabelText("Find text"), {
      target: { value: "enabled" },
    });
    expect(view.getByText("1 of 1")).toBeTruthy();
  }
});

test("compact edit mode keeps File Name mounted and focused across layout changes", () => {
  const fieldPatches: Array<Record<string, string>> = [];
  const textChanges: string[] = [];
  const view = renderJsonFileFields({
    compactLayout: true,
    isEditing: true,
    onChangeFields: (patch) => fieldPatches.push(patch),
    onChangeText: (value) => textChanges.push(value),
  });

  expect(view.container.querySelector(".json-file-compact-name")).toBeTruthy();
  expect(view.queryByText("Content")).toBeNull();

  const nameInput = view.getByLabelText("JSON file name");
  nameInput.focus();
  fireEvent.change(nameInput, { target: { value: "prefs.json" } });
  expect(fieldPatches).toEqual([{ fileName: "prefs.json" }]);

  const contentInput = view.getByLabelText("JSON content");
  fireEvent.change(contentInput, { target: { value: '{"compact":false}' } });
  fireEvent.blur(contentInput);
  expect(textChanges).toEqual(['{"compact":false}']);

  // Rotating across the compact breakpoint keeps the same input node focused.
  nameInput.focus();
  view.rerender(buildJsonFileFields({ compactLayout: false, isEditing: true }));
  expect(view.getByLabelText("JSON file name")).toBe(nameInput);
  expect(document.activeElement).toBe(nameInput);
});
