import { afterEach, expect, test } from "bun:test";
import { WindowMenuProvider } from "@tearleads/windowing";
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { TrackerDocument } from "./TrackerDocument";
import type { TrackerRow } from "./trackerRows";

afterEach(cleanup);

interface SampleRow extends TrackerRow {
  readonly label: string;
}

test("TrackerDocument keeps renderDocumentFields mounted across read/edit and editingRowId changes", () => {
  let mounts = 0;
  let unmounts = 0;

  function PersistentLeading() {
    useEffect(() => {
      mounts += 1;
      return () => {
        unmounts += 1;
      };
    }, []);
    return <div data-testid="tracker-leading">Avatar</div>;
  }

  const rows: ReadonlyArray<SampleRow> = [
    {
      createdAt: "",
      createdBy: "",
      createdByPeer: null,
      fieldEditors: {},
      id: "row-1",
      label: "Oil change",
      updatedAt: "",
      updatedBy: "",
      updatedByPeer: null,
    },
  ];

  function renderTracker(params: {
    editingRowId: string | null;
    isEditing: boolean;
  }) {
    return (
      <WindowMenuProvider>
        <TrackerDocument<SampleRow, string>
          editActionId="sample-tracker-toggle-edit"
          editingRowId={params.editingRowId}
          emptyLabel="No entries"
          isEditing={params.isEditing}
          listLabel="Entries"
          onAddRow={async () => null}
          onRemoveRow={() => undefined}
          onToggleEditing={() => undefined}
          onUpdateRow={() => undefined}
          ready
          renderDocumentFields={({ isEditing }) => (
            <div data-editing={String(isEditing)}>
              <PersistentLeading />
            </div>
          )}
          renderEditRow={({ row }) => <div key={row.id}>{row.label}</div>}
          renderQuickAdd={() => null}
          renderReadRow={({ row }) => <div key={row.id}>{row.label}</div>}
          renderReadTable={() => <div>Read table</div>}
          rows={rows}
        />
      </WindowMenuProvider>
    );
  }

  const view = render(renderTracker({ editingRowId: null, isEditing: false }));
  expect(mounts).toBe(1);
  expect(unmounts).toBe(0);
  expect(view.getByTestId("tracker-leading")).toBeTruthy();

  view.rerender(renderTracker({ editingRowId: null, isEditing: true }));
  expect(mounts).toBe(1);
  expect(unmounts).toBe(0);

  view.rerender(renderTracker({ editingRowId: "row-1", isEditing: true }));
  expect(mounts).toBe(1);
  expect(unmounts).toBe(0);

  view.rerender(renderTracker({ editingRowId: null, isEditing: false }));
  expect(mounts).toBe(1);
  expect(unmounts).toBe(0);
});
