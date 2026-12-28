import { afterEach, expect, test } from "bun:test";
import type { WeightUnit } from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { DocumentRowHost } from "../../../test/helpers/documentRowHost";
import { rowWritersByPeer } from "../../../test/helpers/rowWriters";
import type { RowWriterResolver } from "../../stores/documents/useDocumentRowWriters";
import { WeightFields } from "./Weight";
import type { WeightQuickEntry } from "./WeightQuickAdd";
import type { WeightEntryRow } from "./weightEntries";

afterEach(cleanup);

function makeEntry(
  overrides: Partial<WeightEntryRow> & { id: string },
): WeightEntryRow {
  return {
    weight: "",
    unit: "lb",
    measuredAt: "",
    notes: "",
    createdAt: "",
    createdBy: "",
    createdByPeer: null,
    updatedAt: "",
    updatedBy: "",
    updatedByPeer: null,
    fieldEditors: {},
    ...overrides,
  };
}

const entries: WeightEntryRow[] = [
  makeEntry({
    id: "e1",
    weight: "180.5",
    measuredAt: "2026-07-16T08:30",
    notes: "Before breakfast",
    updatedAt: "2026-07-16T08:30:00.000Z",
    updatedBy: "user-alice",
    updatedByPeer: "7",
  }),
  makeEntry({
    id: "e2",
    weight: "179",
    measuredAt: "2026-07-17T08:15",
  }),
];

// A fully-attributed entry: the weight was last written by peer 9 (→ user-bob);
// every other cell by peer 7 (→ user-alice, the local author, shown as "you").
const attributedEntry = makeEntry({
  id: "e1",
  weight: "180.5",
  measuredAt: "2026-07-16T08:30",
  notes: "Before breakfast",
  createdAt: "2026-07-16T08:00:00.000Z",
  createdBy: "user-alice",
  createdByPeer: "7",
  updatedAt: "2026-07-16T09:00:00.000Z",
  updatedBy: "user-alice",
  updatedByPeer: "9",
  fieldEditors: {
    weight: "9",
    measuredAt: "7",
    notes: "7",
  },
});

const attributedResolver = rowWritersByPeer({
  "7": "user-alice",
  "9": "user-bob",
});

function renderWeightFields(params?: {
  currentAuthorId?: string | null;
  editingEntryId?: string | null;
  entries?: WeightEntryRow[];
  isEditing?: boolean | undefined;
  onAddEntry?: (entry: WeightQuickEntry) => Promise<string | null>;
  onChangeUnit?: (unit: WeightUnit) => void;
  onEnterEdit?: ((id: string) => void) | undefined;
  onRemoveEntry?: (id: string) => void;
  onRenameTracker?: (value: string) => void;
  onToggleEditing?: () => void;
  onUpdateEntry?: (id: string, field: string, value: string) => void;
  ready?: boolean;
  resolveRowWriter?: RowWriterResolver;
  trackerName?: string;
  unit?: WeightUnit;
}) {
  return render(
    <DocumentRowHost>
      <WeightFields
        currentAuthorId={params?.currentAuthorId ?? null}
        editingEntryId={params?.editingEntryId}
        entries={params?.entries ?? entries}
        isEditing={params?.isEditing}
        onAddEntry={params?.onAddEntry ?? (() => Promise.resolve("new-entry"))}
        onChangeUnit={params?.onChangeUnit ?? (() => undefined)}
        onEnterEdit={params?.onEnterEdit}
        onRemoveEntry={params?.onRemoveEntry ?? (() => undefined)}
        onRenameTracker={params?.onRenameTracker ?? (() => undefined)}
        onToggleEditing={params?.onToggleEditing ?? (() => undefined)}
        onUpdateEntry={params?.onUpdateEntry ?? (() => undefined)}
        ready={params?.ready ?? true}
        resolveRowWriter={params?.resolveRowWriter}
        trackerName={params?.trackerName ?? "Morning weigh-ins"}
        trackerNameInputId="weight-name"
        unit={params?.unit ?? "lb"}
        unitInputId="weight-unit"
      />
    </DocumentRowHost>,
  );
}

test("renders entries as editable rows", () => {
  const view = renderWeightFields();

  expect(
    (view.getByLabelText("Weight tracker name") as HTMLInputElement).value,
  ).toBe("Morning weigh-ins");
  expect(
    (view.getByLabelText("New entry unit") as HTMLSelectElement).value,
  ).toBe("lb");
  expect(
    (view.getByLabelText("Entry 1 weight") as HTMLInputElement).value,
  ).toBe("180.5");
  expect(
    (view.getByLabelText("Entry 1 measured at") as HTMLInputElement).value,
  ).toBe("2026-07-16T08:30");
  expect(
    (view.getByLabelText("Entry 2 weight") as HTMLInputElement).value,
  ).toBe("179");
});

test("each weight input is labelled with its own entry's unit", () => {
  const view = renderWeightFields({
    entries: [
      makeEntry({ id: "e1", weight: "180" }),
      makeEntry({ id: "e2", unit: "kg", weight: "82" }),
    ],
  });

  expect(view.getByText("Weight (lb)")).toBeTruthy();
  expect(view.getByText("Weight (kg)")).toBeTruthy();
});

test("toggles editing from the toolbar, not a body button", async () => {
  let toggleCalls = 0;
  const view = renderWeightFields({
    entries: [],
    isEditing: false,
    onToggleEditing: () => {
      toggleCalls += 1;
    },
  });

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Toolbar Edit" })).toBeTruthy();
  });
  // The tracker body carries no Edit control of its own.
  expect(view.queryByRole("button", { name: "Edit" })).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Toolbar Edit" }));
  expect(toggleCalls).toBe(1);
});

test("toolbar and entry actions use Save while editing", async () => {
  const view = renderWeightFields({ isEditing: true });

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Toolbar Save" })).toBeTruthy();
  });
  expect(view.getByRole("button", { name: "Save entry 1" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Toolbar Edit" })).toBeNull();
});

test("toolbar action is disabled while the document is loading", async () => {
  const view = renderWeightFields({ isEditing: false, ready: false });

  await waitFor(() => {
    expect(
      (view.getByRole("button", { name: "Toolbar Edit" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

test("read mode renders formatted weights and change", () => {
  const view = renderWeightFields({
    currentAuthorId: "user-alice",
    isEditing: false,
  });

  expect(view.queryByText("Morning weigh-ins")).toBeNull();
  expect(view.queryByText("New Entry Unit")).toBeNull();
  expect(view.getByText("180.5 lb")).toBeTruthy();
  expect(view.getByText("179 lb")).toBeTruthy();
  // The first entry has nothing to compare against; the second dropped 1.5 lb
  // and carries no note — two em-dashed cells in all.
  expect(view.getAllByText("—")).toHaveLength(2);
  expect(view.getByText("−1.5 lb")).toBeTruthy();
  expect(view.getByText("2026-07-16 08:30")).toBeTruthy();
  expect(view.getByText("Before breakfast")).toBeTruthy();
  expect(view.queryByLabelText("Weight tracker name")).toBeNull();
});

test("read mode reports a gain and an unchanged weight", () => {
  const view = renderWeightFields({
    isEditing: false,
    entries: [
      makeEntry({ id: "e1", weight: "180" }),
      makeEntry({ id: "e2", weight: "182.25" }),
      makeEntry({ id: "e3", weight: "182.25" }),
    ],
  });

  expect(view.getByText("+2.25 lb")).toBeTruthy();
  expect(view.getByText("±0 lb")).toBeTruthy();
});

test("read mode tolerates missing entry values", () => {
  const view = renderWeightFields({
    entries: [makeEntry({ id: "e-missing" })],
    isEditing: false,
  });

  // Weight and measured time fall back to None; the change and the note have
  // nothing to report at all.
  expect(view.getAllByText("None")).toHaveLength(2);
  expect(view.getAllByText("—")).toHaveLength(2);
});

test("read mode leaves the tracker name to the document title bar", () => {
  const view = renderWeightFields({
    entries: [],
    isEditing: false,
    trackerName: "",
  });

  expect(view.queryByText("Weight Tracker")).toBeNull();
  expect(view.getByText("0 entries")).toBeTruthy();
});

test("read mode saves a new entry without entering edit mode", () => {
  const added: WeightQuickEntry[] = [];
  let toggleCalls = 0;
  const view = renderWeightFields({
    entries: [],
    isEditing: false,
    onAddEntry: (entry) => {
      added.push(entry);
      return Promise.resolve("e-new");
    },
    onEnterEdit: () => undefined,
    onToggleEditing: () => {
      toggleCalls += 1;
    },
  });

  fireEvent.click(view.getByRole("button", { name: "Add Entry" }));
  expect(view.queryByRole("button", { name: "Add Entry" })).toBeNull();
  expect(view.queryByText("No entries")).toBeNull();
  const toolbarEdit = view.getByRole("button", { name: "Toolbar Edit" });
  expect((toolbarEdit as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(toolbarEdit);
  expect(view.getByLabelText("Quick add weight")).toBeTruthy();
  fireEvent.change(view.getByLabelText("Quick add weight"), {
    target: { value: "178.5" },
  });
  fireEvent.change(view.getByLabelText("Quick add measured at"), {
    target: { value: "2026-07-25T08:30" },
  });
  fireEvent.change(view.getByLabelText("Quick add notes"), {
    target: { value: "Before breakfast" },
  });
  fireEvent.click(view.getByRole("button", { name: "Save Entry" }));

  expect(added).toEqual([
    {
      measuredAt: "2026-07-25T08:30",
      notes: "Before breakfast",
      weight: "178.5",
    },
  ]);
  expect(view.getByRole("button", { name: "Toolbar Edit" })).toBeTruthy();
  expect(view.queryByLabelText("Weight tracker name")).toBeNull();
  expect(toggleCalls).toBe(0);
});

test("quick add rejects invalid weights and cancel clears the draft", () => {
  const view = renderWeightFields({
    isEditing: false,
    onEnterEdit: () => undefined,
  });

  fireEvent.click(view.getByRole("button", { name: "Add Entry" }));
  const toolbarEdit = view.getByRole("button", { name: "Toolbar Edit" });
  expect((toolbarEdit as HTMLButtonElement).disabled).toBe(true);
  expect(view.queryByRole("button", { name: "Entry 1 actions" })).toBeNull();
  expect(
    view.getByRole("button", { name: "Entry 1 attribution" }),
  ).toBeTruthy();
  const input = view.getByLabelText("Quick add weight");
  fireEvent.change(input, { target: { value: "0" } });

  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(
    (view.getByRole("button", { name: "Save Entry" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);

  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect((toolbarEdit as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(view.getByRole("button", { name: "Add Entry" }));
  expect(
    (view.getByLabelText("Quick add weight") as HTMLInputElement).value,
  ).toBe("");
});

test("entry count follows the rows", () => {
  const view = renderWeightFields({ isEditing: false });
  const rows = view.container.querySelectorAll(".tracker-read-table-row");
  const footer = view.container.querySelector(".tracker-entry-list-footer");
  expect(footer).not.toBeNull();
  const position =
    rows[rows.length - 1]?.compareDocumentPosition(footer as Node) ?? 0;

  expect(footer?.textContent).toBe("2 entries");
  expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("read-only viewer opens attribution directly, without showing values", () => {
  const view = renderWeightFields({
    currentAuthorId: "user-alice",
    isEditing: false,
    // No onEnterEdit → read-only viewer: the single-action kebab opens the
    // attribution directly rather than a one-item menu.
    entries: [attributedEntry],
    resolveRowWriter: attributedResolver,
  });

  expect(view.queryByRole("region", { name: "Entry 1" })).toBeNull();
  const kebab = view.getByRole("button", { name: "Entry 1 attribution" });
  expect(view.queryByRole("button", { name: "Add Entry" })).toBeNull();
  kebab.focus();
  fireEvent.click(kebab);

  const detail = view.getByRole("region", { name: "Entry 1" });
  // The weight resolves to the other writer; the remaining cells to the local one.
  expect(within(detail).getByText("set by user-bob")).toBeTruthy();
  expect(within(detail).getAllByText("set by you").length).toBeGreaterThan(0);
  // The attribution view lists who set each field, never the field values.
  expect(within(detail).queryByText("180.5 lb")).toBeNull();
  expect(within(detail).queryByText("Before breakfast")).toBeNull();

  // Opening moves focus to the detail's title; Back restores it to the kebab so
  // a keyboard user never loses their place in the list.
  expect(document.activeElement?.textContent).toBe("Entry 1");
  fireEvent.click(view.getByRole("button", { name: "Back to Document" }));
  expect(view.queryByRole("region", { name: "Entry 1" })).toBeNull();
  expect(document.activeElement).toBe(kebab);
});

test("writer's kebab menu offers Edit and Attribution", () => {
  const editedEntryIds: string[] = [];
  const view = renderWeightFields({
    currentAuthorId: "user-alice",
    entries: [attributedEntry],
    isEditing: false,
    onEnterEdit: (id) => editedEntryIds.push(id),
    resolveRowWriter: attributedResolver,
  });

  expect(view.queryByRole("region", { name: "Entry 1" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Entry 1 actions" }));
  fireEvent.click(view.getByRole("button", { name: "Attribution" }));

  const detail = view.getByRole("region", { name: "Entry 1" });
  expect(within(detail).getByText("set by user-bob")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Back to Document" }));

  // Edit switches the tracker into edit mode.
  fireEvent.click(view.getByRole("button", { name: "Entry 1 actions" }));
  fireEvent.click(view.getByRole("button", { name: "Edit" }));
  expect(editedEntryIds).toEqual(["e1"]);
});

test("edits tracker name and entry cells through callbacks", () => {
  const renameCalls: string[] = [];
  const updateCalls: Array<[string, string, string]> = [];
  const view = renderWeightFields({
    onRenameTracker: (value) => renameCalls.push(value),
    onUpdateEntry: (id, field, value) => updateCalls.push([id, field, value]),
  });

  fireEvent.change(view.getByLabelText("Weight tracker name"), {
    target: { value: "Cut 2026" },
  });
  fireEvent.change(view.getByLabelText("Entry 1 weight"), {
    target: { value: "181" },
  });
  fireEvent.change(view.getByLabelText("Entry 2 notes"), {
    target: { value: "After run" },
  });

  expect(renameCalls).toEqual(["Cut 2026"]);
  expect(updateCalls).toEqual([
    ["e1", "weight", "181"],
    ["e2", "notes", "After run"],
  ]);
});

test("the new-entry unit stays changeable once the tracker holds entries", () => {
  // It only seeds the next entry; the ones already recorded keep their own unit,
  // so changing it never restates them.
  const unitCalls: WeightUnit[] = [];
  const view = renderWeightFields({
    onChangeUnit: (unit) => unitCalls.push(unit),
  });

  const select = view.getByLabelText("New entry unit") as HTMLSelectElement;
  expect(select.disabled).toBe(false);
  fireEvent.change(select, { target: { value: "kg" } });

  expect(unitCalls).toEqual(["kg"]);
  // The existing lb entries are untouched by the change.
  expect(view.getAllByText("Weight (lb)").length).toBe(2);
});

test("marks out-of-range weights invalid without blocking edits", () => {
  const view = renderWeightFields({
    entries: [makeEntry({ id: "e-bad", weight: "8000" })],
  });

  expect(
    view.getByLabelText("Entry 1 weight").getAttribute("aria-invalid"),
  ).toBe("true");
});

test("a targeted entry saves independently beside Remove", () => {
  const removals: string[] = [];
  const view = renderWeightFields({
    currentAuthorId: "user-alice",
    editingEntryId: "e1",
    onRemoveEntry: (id) => removals.push(id),
    entries: [attributedEntry, makeEntry({ id: "e2" })],
    resolveRowWriter: attributedResolver,
  });

  const remove = view.getByRole("button", { name: "Remove entry 1" });
  const save = view.getByRole("button", { name: "Save entry 1" });
  expect(save.parentElement).toBe(remove.parentElement);
  expect(view.queryByLabelText("Entry 2 weight")).toBeNull();
  fireEvent.click(save);
  expect(view.queryByLabelText("Entry 1 weight")).toBeNull();
  expect(view.getByText(/by user-bob/u)).toBeTruthy();
  expect(view.getByRole("button", { name: "Toolbar Save" })).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Entry 1 actions" }));
  fireEvent.click(view.getByRole("button", { name: "Edit" }));
  fireEvent.click(view.getByRole("button", { name: "Remove entry 1" }));
  expect(removals).toEqual(["e1"]);
});

test("disables controls while the document is loading", () => {
  const view = renderWeightFields({ ready: false });

  expect(
    (view.getByLabelText("Weight tracker name") as HTMLInputElement).disabled,
  ).toBe(true);
  expect(
    (view.getByLabelText("New entry unit") as HTMLSelectElement).disabled,
  ).toBe(true);
  expect(
    (view.getByLabelText("Entry 1 weight") as HTMLInputElement).disabled,
  ).toBe(true);
  expect(
    (view.getByRole("button", { name: "Add Entry" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (
      view.getByRole("button", {
        name: "Save entry 1",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});
