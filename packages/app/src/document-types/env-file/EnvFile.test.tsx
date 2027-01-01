import { afterEach, expect, test } from "bun:test";
import { ENV_FILE_VARIABLE_NAME_PATTERN } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { DocumentRowHost } from "../../../test/helpers/documentRowHost";
import {
  clickButton,
  getButton,
  getInput,
  sharedFieldsProps,
  type TrackerFieldsTestParams,
  testTrackerDocument,
} from "../../../test/helpers/trackers/trackerDocumentSuite";
import {
  attributedMetadata,
  attributedResolver,
  makeVariable,
} from "../../../test/helpers/trackers/trackerRowFixtures";
import { EnvFileFields } from "./EnvFile";
import type { EnvFileQuickVariable } from "./EnvFileQuickAdd";
import type { EnvVariableRow } from "./envFileVariables";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  "clipboard",
);

afterEach(() => {
  cleanup();
  if (originalClipboardDescriptor) {
    Object.defineProperty(
      Navigator.prototype,
      "clipboard",
      originalClipboardDescriptor,
    );
  } else {
    delete (Navigator.prototype as { clipboard?: Clipboard }).clipboard;
  }
});

function installClipboard(copied: string[]): void {
  Object.defineProperty(Navigator.prototype, "clipboard", {
    configurable: true,
    get: () => ({
      writeText: (value: string) => {
        copied.push(value);
        return Promise.resolve();
      },
    }),
  });
}

const variables: EnvVariableRow[] = [
  makeVariable({
    id: "v1",
    key: "API_URL",
    value: "https://api.example.test",
    updatedAt: "2026-07-16T08:30:00.000Z",
    updatedBy: "user-alice",
    updatedByPeer: "7",
  }),
  makeVariable({ id: "v2", key: "DEBUG", value: "true" }),
];

// The key was last written by peer 7, the value by peer 9.
const attributedVariable = makeVariable({
  ...attributedMetadata,
  id: "v-secret",
  key: "DATABASE_PASSWORD",
  value: "super-secret",
  fieldEditors: { key: "7", value: "9" },
});

function renderEnvFileFields(
  params?: TrackerFieldsTestParams<EnvVariableRow, EnvFileQuickVariable>,
) {
  return render(
    <DocumentRowHost>
      <EnvFileFields
        {...sharedFieldsProps(params)}
        editingVariableId={params?.editingRowId}
        fileName={params?.name ?? ".env.local"}
        fileNameInputId="env-file-name"
        onAddVariable={
          params?.onAddRow ?? (() => Promise.resolve("new-variable"))
        }
        onRemoveVariable={params?.onRemoveRow ?? (() => undefined)}
        onRenameFile={params?.onRename ?? (() => undefined)}
        onUpdateVariable={params?.onUpdateRow ?? (() => undefined)}
        variables={params?.rows ?? variables}
      />
    </DocumentRowHost>,
  );
}

testTrackerDocument({
  addLabel: "Add Variable",
  attributedRow: attributedVariable,
  blankRow: makeVariable({ id: "v2", key: "DEBUG", value: "true" }),
  editControls: [".env file name", "Env variable 1 key"],
  edits: {
    cells: [
      ["Env variable 1 key", "PUBLIC_API_URL"],
      ["Env variable 2 value", "false"],
    ],
    name: ".env.production",
    updates: [
      ["v1", "key", "PUBLIC_API_URL"],
      ["v2", "value", "false"],
    ],
  },
  emptyLabel: "No variables",
  nameLabel: ".env file name",
  nameNoun: "file",
  noun: "variable",
  quickAdd: {
    fields: [
      ["Quick add env variable key", "API_TOKEN"],
      ["Quick add env variable value", "secret"],
    ],
    saved: { key: "API_TOKEN", value: "secret" },
  },
  render: renderEnvFileFields,
  rowLabel: "Env variable",
  saveLabel: "Save Variable",
  secondRowCell: "Env variable 2 key",
});

test("renders env variables as editable key value rows", () => {
  const view = renderEnvFileFields();

  expect(getInput(view, ".env file name").value).toBe(".env.local");
  expect(getInput(view, "Env variable 1 key").value).toBe("API_URL");
  const value = getInput(view, "Env variable 1 value");
  expect(value.type).toBe("text");
  expect(value.autocomplete).toBe("off");
  expect(value.value).toBe("https://api.example.test");
  expect(
    value
      .closest(".env-file-variable-value-field")
      ?.classList.contains("env-file-variable-value-revealed"),
  ).toBe(false);
  clickButton(view, "Show Env variable 1 value");
  expect(value.type).toBe("text");
  expect(
    value
      .closest(".env-file-variable-value-field")
      ?.classList.contains("env-file-variable-value-revealed"),
  ).toBe(true);
  clickButton(view, "Hide Env variable 1 value");
  expect(value.type).toBe("text");
  expect(view.container.querySelector(".env-file-variable-row")).toBeTruthy();
});

test("read mode masks every value and shows the final four characters", () => {
  const view = renderEnvFileFields({
    currentAuthorId: "user-alice",
    rows: [
      variables[0] as EnvVariableRow,
      makeVariable({
        id: "v3",
        key: "DATABASE_PASSWORD",
        value: "super-secret",
        updatedAt: "2026-07-16T09:00:00.000Z",
        updatedBy: "user-bob",
      }),
    ],
    isEditing: false,
  });

  expect(view.queryByText(".env.local")).toBeNull();
  expect(view.getByText("API_URL")).toBeTruthy();
  expect(view.getByText("********test")).toBeTruthy();
  expect(view.getByText("DATABASE_PASSWORD")).toBeTruthy();
  expect(view.getByText("********cret")).toBeTruthy();
  expect(view.queryByText("https://api.example.test")).toBeNull();
  expect(view.queryByText("super-secret")).toBeNull();
  expect(view.queryByLabelText(".env file name")).toBeNull();
});

test("read mode reveals and copies the original env value", async () => {
  const copied: string[] = [];
  installClipboard(copied);
  const view = renderEnvFileFields({ isEditing: false });

  expect(view.getByText("********test")).toBeTruthy();
  clickButton(view, "Show Env variable 1 value");
  expect(view.getByText("https://api.example.test")).toBeTruthy();
  expect(getButton(view, "Hide Env variable 1 value")).toBeTruthy();

  const copy = getButton(view, "Copy Env variable 1 value");
  fireEvent.click(copy);
  await waitFor(() => {
    expect(copy.getAttribute("title")).toBe("Copied to clipboard");
  });
  expect(copied).toEqual(["https://api.example.test"]);
});

test("read mode tolerates missing variable values", () => {
  const view = renderEnvFileFields({
    rows: [makeVariable({ id: "v-missing" })],
    isEditing: false,
  });

  expect(view.getAllByText("None")).toHaveLength(2);
});

test("read mode drills into a variable detail, keeping secrets masked", () => {
  const view = renderEnvFileFields({
    currentAuthorId: "user-alice",
    isEditing: false,
    resolveRowWriter: attributedResolver,
    rows: [attributedVariable],
  });

  const kebab = getButton(view, "Env variable 1 details");
  kebab.focus();
  fireEvent.click(kebab);

  expect(view.getByRole("region", { name: "DATABASE_PASSWORD" })).toBeTruthy();
  // The secret stays masked in the drill-down and never leaks in cleartext.
  expect(view.queryByText("super-secret")).toBeNull();
  expect(view.getByText("set by you")).toBeTruthy();
  expect(view.getByText("set by user-bob")).toBeTruthy();

  // Opening moves focus to the detail's title; Back restores it to the kebab.
  expect(document.activeElement?.textContent).toBe("DATABASE_PASSWORD");
  clickButton(view, "Back to Document");
  expect(view.queryByRole("region", { name: "DATABASE_PASSWORD" })).toBeNull();
  expect(document.activeElement).toBe(kebab);
});

test("marks existing malformed variable keys invalid", () => {
  const view = renderEnvFileFields({
    rows: [makeVariable({ id: "v-bad", key: "BAD KEY", value: "bad" })],
  });

  expect(
    view.getByLabelText("Env variable 1 key").getAttribute("aria-invalid"),
  ).toBe("true");
  expect(
    view.getByLabelText("Env variable 1 key").getAttribute("pattern"),
  ).toBe(ENV_FILE_VARIABLE_NAME_PATTERN);
});

test("quick add rejects malformed keys and cancel clears the draft", () => {
  const view = renderEnvFileFields();

  clickButton(view, "Add Variable");
  const key = view.getByLabelText("Quick add env variable key");
  expect(getInput(view, "Quick add env variable value").type).toBe("text");
  fireEvent.change(key, { target: { value: "BAD KEY" } });
  expect(key.getAttribute("aria-invalid")).toBe("true");
  expect(getButton(view, "Save Variable").disabled).toBe(true);

  clickButton(view, "Cancel");
  clickButton(view, "Add Variable");
  expect(getInput(view, "Quick add env variable key").value).toBe("");
});

test("a variable kebab targets only that variable for editing", () => {
  const editedVariableIds: string[] = [];
  const readView = renderEnvFileFields({
    isEditing: false,
    onEnterEdit: (id) => editedVariableIds.push(id),
  });

  clickButton(readView, "Env variable 2 actions");
  clickButton(readView, "Edit");
  expect(editedVariableIds).toEqual(["v2"]);
  readView.unmount();

  const editView = renderEnvFileFields({ editingRowId: "v2" });
  expect(editView.queryByLabelText("Env variable 1 key")).toBeNull();
  expect(editView.getByLabelText("Env variable 2 key")).toBeTruthy();
  expect(getButton(editView, "Env variable 1 actions")).toBeTruthy();
  expect(
    editView.queryByRole("button", { name: "Env variable 2 actions" }),
  ).toBeNull();
});

test("a pending variable owns the read-mode entry state", () => {
  const view = renderEnvFileFields({
    isEditing: false,
    onEnterEdit: () => undefined,
  });

  clickButton(view, "Env variable 1 actions");
  expect(getButton(view, "Edit")).toBeTruthy();
  clickButton(view, "Add Variable");
  expect(getButton(view, "Toolbar Edit").disabled).toBe(true);
  expect(
    view.queryByRole("button", { name: "Env variable 1 actions" }),
  ).toBeNull();
  expect(getButton(view, "Env variable 1 details")).toBeTruthy();

  clickButton(view, "Cancel");
  expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
  expect(getButton(view, "Toolbar Edit").disabled).toBe(false);
});

test("edit toggle lives in the toolbar, not the document body", () => {
  let toggles = 0;
  const view = renderEnvFileFields({
    isEditing: false,
    onToggleEditing: () => {
      toggles += 1;
    },
  });

  expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
  clickButton(view, "Toolbar Edit");

  expect(toggles).toBe(1);
});
