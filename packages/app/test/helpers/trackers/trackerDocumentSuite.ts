import { expect, test } from "bun:test";
import {
  fireEvent,
  type RenderResult,
  waitFor,
  within,
} from "@testing-library/react";
import type { TrackerRow } from "../../../src/document-types/shared/tracker/trackerRows";
import type { RowWriterResolver } from "../../../src/stores/documents/useDocumentRowWriters";
import { attributedResolver } from "./trackerRowFixtures";

/** One tracker document's props under the names every tracker shares. */
export interface TrackerFieldsTestParams<Row, QuickRow> {
  currentAuthorId?: string | null;
  editingRowId?: string | null;
  isEditing?: boolean | undefined;
  name?: string;
  onAddRow?: (row: QuickRow) => Promise<string | null>;
  onEnterEdit?: ((id: string) => void) | undefined;
  onRemoveRow?: (id: string) => void;
  onRename?: (value: string) => void;
  onToggleEditing?: () => void;
  onUpdateRow?: (id: string, field: string, value: string) => void;
  ready?: boolean;
  resolveRowWriter?: RowWriterResolver;
  rows?: Row[];
}

type LabelledValue = readonly [label: string, value: string];

interface TrackerDocumentSpec<Row extends TrackerRow, QuickRow> {
  readonly addLabel: string;
  /** Carries `attributedMetadata`. */
  readonly attributedRow: Row;
  readonly blankRow: Row;
  /** Edit-mode controls that wait for the document, first row's cell last. */
  readonly editControls: readonly [...string[], string];
  readonly edits: {
    readonly cells: ReadonlyArray<LabelledValue>;
    readonly name: string;
    readonly updates: ReadonlyArray<
      readonly [id: string, field: string, value: string]
    >;
  };
  readonly emptyLabel: string;
  readonly nameLabel: string;
  readonly nameNoun: string;
  readonly noun: string;
  readonly quickAdd: {
    readonly fields: readonly [LabelledValue, ...LabelledValue[]];
    readonly saved: QuickRow;
  };
  /**
   * Renders two rows by default, under the ids `edits.updates` names, with
   * editing on and the document ready.
   */
  readonly render: (
    params?: TrackerFieldsTestParams<Row, QuickRow>,
  ) => RenderResult;
  /** How row 1's controls name it, as in "Reading 1 actions". */
  readonly rowLabel: string;
  readonly saveLabel: string;
  /** The second row's label for the cell `editControls` ends with. */
  readonly secondRowCell: string;
}

/** The props every tracker's fields component takes under the same name. */
export function sharedFieldsProps<Row, QuickRow>(
  params: TrackerFieldsTestParams<Row, QuickRow> | undefined,
) {
  return {
    currentAuthorId: params?.currentAuthorId ?? null,
    isEditing: params?.isEditing,
    onEnterEdit: params?.onEnterEdit,
    onToggleEditing: params?.onToggleEditing ?? (() => undefined),
    ready: params?.ready ?? true,
    resolveRowWriter: params?.resolveRowWriter,
  };
}

export function getButton(view: RenderResult, name: string) {
  return view.getByRole("button", { name }) as HTMLButtonElement;
}

export function clickButton(view: RenderResult, name: string) {
  fireEvent.click(getButton(view, name));
}

export function getInput(view: RenderResult, label: string) {
  return view.getByLabelText(label) as HTMLInputElement;
}

function changeField(view: RenderResult, [label, value]: LabelledValue): void {
  fireEvent.change(view.getByLabelText(label), { target: { value } });
}

function testTrackerToolbar<Row extends TrackerRow, QuickRow>(
  spec: TrackerDocumentSpec<Row, QuickRow>,
) {
  test("toggles editing from the toolbar, not a body button", async () => {
    let toggleCalls = 0;
    const view = spec.render({
      isEditing: false,
      onToggleEditing: () => {
        toggleCalls += 1;
      },
      rows: [],
    });

    await waitFor(() => {
      expect(getButton(view, "Toolbar Edit")).toBeTruthy();
    });
    // The tracker body carries no Edit control of its own.
    expect(view.queryByRole("button", { name: "Edit" })).toBeNull();

    clickButton(view, "Toolbar Edit");
    expect(toggleCalls).toBe(1);
  });

  test("toolbar and entry actions use Save while editing", async () => {
    const view = spec.render({ isEditing: true });

    await waitFor(() => {
      expect(getButton(view, "Toolbar Save")).toBeTruthy();
    });
    expect(
      getButton(view, `Save ${spec.rowLabel.toLowerCase()} 1`),
    ).toBeTruthy();
    expect(view.queryByRole("button", { name: "Toolbar Edit" })).toBeNull();
  });

  test("toolbar action is disabled while the document is loading", async () => {
    const view = spec.render({ isEditing: false, ready: false });

    await waitFor(() => {
      expect(getButton(view, "Toolbar Edit").disabled).toBe(true);
    });
  });
}

function testTrackerRowEditing<Row extends TrackerRow, QuickRow>(
  spec: TrackerDocumentSpec<Row, QuickRow>,
) {
  const rowName = spec.rowLabel.toLowerCase();
  const firstRowCell = spec.editControls[spec.editControls.length - 1] ?? "";

  test(`edits ${spec.nameNoun} name and ${spec.noun} cells through callbacks`, () => {
    const renameCalls: string[] = [];
    const updateCalls: Array<readonly [string, string, string]> = [];
    const view = spec.render({
      onRename: (value) => renameCalls.push(value),
      onUpdateRow: (id, field, value) => updateCalls.push([id, field, value]),
    });

    changeField(view, [spec.nameLabel, spec.edits.name]);
    for (const cell of spec.edits.cells) changeField(view, cell);

    expect(renameCalls).toEqual([spec.edits.name]);
    expect(updateCalls).toEqual([...spec.edits.updates]);
  });

  test(`each ${spec.noun} saves independently beside Remove`, () => {
    const removals: string[] = [];
    const view = spec.render({
      currentAuthorId: "user-alice",
      onRemoveRow: (id) => removals.push(id),
      resolveRowWriter: attributedResolver,
      rows: [spec.attributedRow, spec.blankRow],
    });

    const remove = getButton(view, `Remove ${rowName} 1`);
    const save = getButton(view, `Save ${rowName} 1`);
    expect(save.parentElement).toBe(remove.parentElement);
    fireEvent.click(save);
    expect(view.queryByLabelText(firstRowCell)).toBeNull();
    expect(view.getByLabelText(spec.secondRowCell)).toBeTruthy();
    expect(view.getByText(/by user-bob/u)).toBeTruthy();
    expect(getButton(view, "Toolbar Save")).toBeTruthy();

    clickButton(view, `${spec.rowLabel} 1 actions`);
    clickButton(view, "Edit");
    clickButton(view, `Remove ${rowName} 1`);
    expect(removals).toEqual([spec.attributedRow.id]);
  });

  test("disables controls while the document is loading", () => {
    const view = spec.render({ ready: false });

    for (const label of spec.editControls) {
      expect(getInput(view, label).disabled).toBe(true);
    }
    expect(getButton(view, spec.addLabel).disabled).toBe(true);
    expect(getButton(view, `Save ${rowName} 1`).disabled).toBe(true);
  });
}

function testTrackerReadMode<Row extends TrackerRow, QuickRow>(
  spec: TrackerDocumentSpec<Row, QuickRow>,
) {
  test(`${spec.noun} count follows the rows`, () => {
    const view = spec.render({ isEditing: false });
    const rows = view.container.querySelectorAll(".tracker-read-table-row");
    const footer = view.container.querySelector(".tracker-entry-list-footer");
    expect(footer).not.toBeNull();
    const position =
      rows[rows.length - 1]?.compareDocumentPosition(footer as Node) ?? 0;

    expect(footer?.textContent).toBe("2 entries");
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test(`read mode saves a new ${spec.noun} without entering edit mode`, () => {
    const added: QuickRow[] = [];
    let toggleCalls = 0;
    const view = spec.render({
      isEditing: false,
      onAddRow: (row) => {
        added.push(row);
        return Promise.resolve("new-row");
      },
      onEnterEdit: () => undefined,
      onToggleEditing: () => {
        toggleCalls += 1;
      },
      rows: [],
    });

    clickButton(view, spec.addLabel);
    expect(view.queryByRole("button", { name: spec.addLabel })).toBeNull();
    expect(view.queryByText(spec.emptyLabel)).toBeNull();
    const toolbarEdit = getButton(view, "Toolbar Edit");
    expect(toolbarEdit.disabled).toBe(true);
    fireEvent.click(toolbarEdit);
    expect(view.getByLabelText(spec.quickAdd.fields[0][0])).toBeTruthy();
    for (const field of spec.quickAdd.fields) changeField(view, field);
    clickButton(view, spec.saveLabel);

    expect(added).toEqual([spec.quickAdd.saved]);
    expect(getButton(view, spec.addLabel)).toBeTruthy();
    expect(getButton(view, "Toolbar Edit").disabled).toBe(false);
    expect(view.queryByLabelText(spec.nameLabel)).toBeNull();
    expect(toggleCalls).toBe(0);
  });
}

/** Registers the behavior every tracker document shares. */
export function testTrackerDocument<Row extends TrackerRow, QuickRow>(
  spec: TrackerDocumentSpec<Row, QuickRow>,
) {
  testTrackerToolbar(spec);
  testTrackerRowEditing(spec);
  testTrackerReadMode(spec);
}

interface MeasurementTrackerSpec<Row extends TrackerRow, QuickRow>
  extends TrackerDocumentSpec<Row, QuickRow> {
  /** What an unnamed tracker's title bar reads. */
  readonly documentTitle: string;
  /** Values of `attributedRow` its attribution must not repeat. */
  readonly hiddenValues: ReadonlyArray<string>;
  readonly invalidQuickAdd: {
    readonly fields: readonly [LabelledValue, ...LabelledValue[]];
    readonly plural: string;
  };
}

function testMeasurementAttribution<Row extends TrackerRow, QuickRow>(
  spec: MeasurementTrackerSpec<Row, QuickRow>,
) {
  const row = `${spec.rowLabel} 1`;

  function expectFieldWritersOnly(detail: HTMLElement) {
    expect(within(detail).getByText("set by user-bob")).toBeTruthy();
    for (const value of spec.hiddenValues) {
      expect(within(detail).queryByText(value)).toBeNull();
    }
  }

  test("read-only viewer opens attribution directly, without showing values", () => {
    // No onEnterEdit: a read-only viewer's single-action kebab opens the
    // attribution directly rather than a one-item menu.
    const view = spec.render({
      currentAuthorId: "user-alice",
      isEditing: false,
      resolveRowWriter: attributedResolver,
      rows: [spec.attributedRow],
    });

    expect(view.queryByRole("region", { name: row })).toBeNull();
    const kebab = getButton(view, `${row} attribution`);
    expect(view.queryByRole("button", { name: spec.addLabel })).toBeNull();
    kebab.focus();
    fireEvent.click(kebab);

    // One field resolves to the other writer; the rest to the local author.
    const detail = view.getByRole("region", { name: row });
    expectFieldWritersOnly(detail);
    expect(within(detail).getAllByText("set by you").length).toBeGreaterThan(0);

    // Opening moves focus to the detail's title; Back restores it to the kebab
    // so a keyboard user never loses their place in the list.
    expect(document.activeElement?.textContent).toBe(row);
    clickButton(view, "Back to Document");
    expect(view.queryByRole("region", { name: row })).toBeNull();
    expect(document.activeElement).toBe(kebab);
  });

  test("writer's kebab menu offers Edit and Attribution", () => {
    const editedRowIds: string[] = [];
    const view = spec.render({
      currentAuthorId: "user-alice",
      isEditing: false,
      onEnterEdit: (id) => editedRowIds.push(id),
      resolveRowWriter: attributedResolver,
      rows: [spec.attributedRow],
    });

    expect(view.queryByRole("region", { name: row })).toBeNull();
    clickButton(view, `${row} actions`);
    clickButton(view, "Attribution");
    expectFieldWritersOnly(view.getByRole("region", { name: row }));
    clickButton(view, "Back to Document");

    // Edit switches the tracker into edit mode.
    clickButton(view, `${row} actions`);
    clickButton(view, "Edit");
    expect(editedRowIds).toEqual([spec.attributedRow.id]);
  });
}

/** Registers what trackers of measurements share beyond `testTrackerDocument`. */
export function testMeasurementTracker<Row extends TrackerRow, QuickRow>(
  spec: MeasurementTrackerSpec<Row, QuickRow>,
) {
  testTrackerDocument(spec);
  testMeasurementAttribution(spec);

  test("read mode leaves the tracker name to the document title bar", () => {
    const view = spec.render({ isEditing: false, name: "", rows: [] });

    expect(view.queryByText(spec.documentTitle)).toBeNull();
    expect(view.getByText("0 entries")).toBeTruthy();
  });

  test(`quick add rejects invalid ${spec.invalidQuickAdd.plural} and cancel clears the draft`, () => {
    const view = spec.render({
      isEditing: false,
      onEnterEdit: () => undefined,
    });

    clickButton(view, spec.addLabel);
    const toolbarEdit = getButton(view, "Toolbar Edit");
    expect(toolbarEdit.disabled).toBe(true);
    expect(
      view.queryByRole("button", { name: `${spec.rowLabel} 1 actions` }),
    ).toBeNull();
    expect(getButton(view, `${spec.rowLabel} 1 attribution`)).toBeTruthy();
    const [invalidLabel] = spec.invalidQuickAdd.fields[0];
    for (const field of spec.invalidQuickAdd.fields) changeField(view, field);

    expect(view.getByLabelText(invalidLabel).getAttribute("aria-invalid")).toBe(
      "true",
    );
    expect(getButton(view, spec.saveLabel).disabled).toBe(true);

    clickButton(view, "Cancel");
    expect(toolbarEdit.disabled).toBe(false);
    clickButton(view, spec.addLabel);
    expect(getInput(view, invalidLabel).value).toBe("");
  });
}
