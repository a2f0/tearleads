import { afterEach, expect, test } from "bun:test";
import type { JsonFileDocumentFields } from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { JsonFileFields } from "./JsonFileDocument";

afterEach(cleanup);

const jsonFields: JsonFileDocumentFields = {
  fileName: "settings.json",
};
const jsonText = '{\n  "theme": "dusk",\n  "compact": true\n}';

function renderCompactJsonFile(
  overrides: Partial<Parameters<typeof JsonFileFields>[0]> = {},
) {
  return render(
    <JsonFileFields
      compactLayout
      contentInputId="compact-json-content"
      fields={jsonFields}
      fileNameInputId="compact-json-file-name"
      onChangeFields={() => undefined}
      onChangeText={() => undefined}
      onToggleEditing={() => undefined}
      ready
      text={jsonText}
      {...overrides}
    />,
  );
}

test("compact read mode omits redundant File Name and Content labels and shows JSON directly", () => {
  const view = renderCompactJsonFile();

  expect(
    view.container.querySelector(".json-file-document--compact"),
  ).toBeTruthy();
  expect(view.queryByText("File Name")).toBeNull();
  expect(view.queryByText("settings.json")).toBeNull();
  expect(view.queryByText("Content")).toBeNull();
  expect(
    view.container.querySelector(".json-file-content-view")?.textContent,
  ).toBe(jsonText);
});

test("compact read mode supports in-document Find without metadata chrome", () => {
  const view = renderCompactJsonFile();
  const root = view.container.querySelector<HTMLElement>(
    ".json-file-document--compact",
  );
  expect(root).not.toBeNull();
  if (!root) return;

  fireEvent.keyDown(root, { key: "f", metaKey: true });
  const input = view.getByLabelText("Find text");
  fireEvent.change(input, { target: { value: "dusk" } });

  expect(view.getByText("1 of 1")).toBeTruthy();
});

test("compact edit mode keeps the File Name rename field and full-pane JSON editor", () => {
  const fieldPatches: Array<Record<string, string>> = [];
  const textChanges: string[] = [];
  const view = renderCompactJsonFile({
    isEditing: true,
    onChangeFields: (patch) => fieldPatches.push(patch),
    onChangeText: (value) => textChanges.push(value),
  });

  expect(view.container.querySelector(".json-file-compact-name")).toBeTruthy();
  expect(view.queryByText("Content")).toBeNull();

  const nameInput = view.getByLabelText("JSON file name");
  fireEvent.change(nameInput, { target: { value: "prefs.json" } });
  expect(fieldPatches).toEqual([{ fileName: "prefs.json" }]);

  const contentInput = view.getByLabelText("JSON content");
  fireEvent.change(contentInput, { target: { value: '{"compact":false}' } });
  fireEvent.blur(contentInput);
  expect(textChanges).toEqual(['{"compact":false}']);
});
