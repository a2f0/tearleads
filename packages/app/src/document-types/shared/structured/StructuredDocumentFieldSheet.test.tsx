import { afterEach, expect, test } from "bun:test";
import { KEYBOARD_TAB_SCOPE_ATTR } from "@tearleads/windowing";
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { StructuredDocumentField } from "./StructuredDocument";
import { StructuredDocumentFieldSheet } from "./StructuredDocumentFieldSheet";
import type { StructuredDocumentLayout } from "./structuredDocumentLayout";

afterEach(cleanup);

type SampleKey = "make" | "model" | "plate" | "notes";

const SAMPLE_ITEMS: ReadonlyArray<{
  readonly key: SampleKey;
  readonly label: string;
  readonly value: string;
}> = [
  { key: "make", label: "Make", value: "Toyota" },
  { key: "model", label: "Model", value: "RAV4" },
  { key: "plate", label: "Plate", value: "8ABC123" },
  { key: "notes", label: "Notes", value: "Garage kept" },
];

const SAMPLE_LAYOUT: StructuredDocumentLayout<SampleKey> = {
  sections: [
    { fields: ["make", "model"], title: "Vehicle" },
    { fields: ["plate", "notes"], title: "Registration" },
  ],
  spans: {
    notes: "full",
  },
};

test("renders flat property and edit grids when no sections are given", () => {
  const renderFlat = (isEditing: boolean) => (
    <StructuredDocumentFieldSheet
      getKey={(item) => item.key}
      isEditing={isEditing}
      items={SAMPLE_ITEMS}
      layout={{ spans: { notes: "wide" } }}
      renderEditField={(item, span) => (
        <StructuredDocumentField
          key={item.key}
          inputId={`edit-${item.key}`}
          label={item.label}
          span={span}
        >
          <input id={`edit-${item.key}`} defaultValue={item.value} />
        </StructuredDocumentField>
      )}
      renderReadField={(item, span) => ({
        fieldKey: item.key,
        label: item.label,
        span,
        value: item.value,
      })}
    />
  );

  const view = render(renderFlat(false));

  expect(
    view.container.querySelectorAll(".structured-document-read-fields"),
  ).toHaveLength(1);
  expect(
    view.container.querySelectorAll(".structured-document-section"),
  ).toHaveLength(0);
  expect(
    view.container.querySelector(".structured-document-read-field--wide"),
  ).not.toBeNull();

  view.rerender(renderFlat(true));

  const editRoot = view.container.querySelector(".structured-document-fields");
  expect(editRoot?.getAttribute(KEYBOARD_TAB_SCOPE_ATTR)).toBe("true");
  expect(
    view.container.querySelectorAll(".structured-document-section"),
  ).toHaveLength(0);
  expect(
    view.container.querySelector(".structured-document-field--wide"),
  ).not.toBeNull();
});

test("renders grouped sections inside one root container and keeps leading mounted across read/edit switches", () => {
  let mounts = 0;
  let unmounts = 0;
  function LeadingProbe() {
    useEffect(() => {
      mounts += 1;
      return () => {
        unmounts += 1;
      };
    }, []);
    return <div data-testid="leading-probe">Avatar</div>;
  }

  const renderSheet = (isEditing: boolean) => (
    <StructuredDocumentFieldSheet
      getKey={(item) => item.key}
      isEditing={isEditing}
      items={SAMPLE_ITEMS}
      layout={SAMPLE_LAYOUT}
      leading={<LeadingProbe />}
      renderEditField={(item, span) => (
        <StructuredDocumentField
          key={item.key}
          inputId={`edit-${item.key}`}
          label={item.label}
          span={span}
        >
          <input id={`edit-${item.key}`} defaultValue={item.value} />
        </StructuredDocumentField>
      )}
      renderReadField={(item, span) => ({
        fieldKey: item.key,
        label: item.label,
        span,
        value: item.value,
      })}
    />
  );

  const view = render(renderSheet(false));
  expect(mounts).toBe(1);
  expect(unmounts).toBe(0);
  expect(
    view.container.querySelectorAll(".structured-document-read-fields"),
  ).toHaveLength(1);
  expect(view.getByRole("region", { name: "Vehicle" })).toBeTruthy();
  expect(view.getByRole("region", { name: "Registration" })).toBeTruthy();
  expect(
    view.container.querySelector(".structured-document-read-field--full"),
  ).not.toBeNull();

  view.rerender(renderSheet(true));
  expect(mounts).toBe(1);
  expect(unmounts).toBe(0);
  const editRoot = view.container.querySelector(".structured-document-fields");
  expect(editRoot?.getAttribute(KEYBOARD_TAB_SCOPE_ATTR)).toBe("true");
  expect(
    view.container.querySelector(".structured-document-field--full"),
  ).not.toBeNull();
  expect(view.getByTestId("leading-probe")).toBeTruthy();
});
