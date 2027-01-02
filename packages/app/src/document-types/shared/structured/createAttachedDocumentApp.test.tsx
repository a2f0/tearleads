import { afterEach, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
} from "@testing-library/react";
import { WithWindowToolbar } from "../../../../test/helpers/windowToolbarProbe";
import { CreditCardDocumentApp } from "../../credit-card/CreditCardApp";
import { DriverLicenseDocumentApp } from "../../drivers-license/DriverLicenseApp";
import { InsurancePolicyDocumentApp } from "../../insurance-policy/InsurancePolicyApp";
import { LicenseDocumentApp } from "../../license/LicenseApp";
import { PassportDocumentApp } from "../../passport/PassportApp";
import { AttachedDocumentFields } from "./createAttachedDocumentApp";
import {
  type StructuredDocumentFieldsProps,
  StructuredInputFields,
} from "./StructuredInputFields";
import type { AttachedStructuredDocument } from "./useAttachedStructuredDocument";

afterEach(cleanup);

type Fields = { owner: string };

function OwnerFields(params: StructuredDocumentFieldsProps<Fields>) {
  return (
    <StructuredInputFields
      {...params}
      definitions={[{ key: "owner", label: "Owner" }]}
    />
  );
}

function renderFields(
  overrides: Partial<AttachedStructuredDocument<Fields>> = {},
  Fields = OwnerFields,
) {
  const writes: unknown[] = [];
  let toggles = 0;
  const view = render(
    <WithWindowToolbar>
      <AttachedDocumentFields
        doc={{
          canWrite: true,
          fields: { owner: "Ada" },
          isEditing: false,
          ready: true,
          setStructuredFields: async (...write) => {
            writes.push(write);
          },
          toggleEditing: () => {
            toggles += 1;
          },
          ...overrides,
        }}
        Fields={Fields}
        kind="passport"
      />
    </WithWindowToolbar>,
  );
  return { toggles: () => toggles, view, writes };
}

function isToolbarToggleDisabled(view: RenderResult) {
  const toggle = view.getByRole("button", { name: "Toolbar Done" });
  return (toggle as HTMLButtonElement).disabled;
}

test("the edit toggle lives in the toolbar, not the document body", () => {
  const { toggles, view } = renderFields();

  expect(view.getByText("Ada")).toBeTruthy();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Toolbar Edit" }));

  expect(toggles()).toBe(1);
});

test("edits are written under the document's kind, and the toolbar reads Done", () => {
  const { view, writes } = renderFields({ isEditing: true });

  expect(view.getByRole("button", { name: "Toolbar Done" })).toBeTruthy();
  fireEvent.change(view.getByLabelText("Owner"), {
    target: { value: "Grace" },
  });

  expect(writes).toEqual([["passport", { owner: "Grace" }]]);
});

test("a document that cannot be written is only read, with its toggle disabled", () => {
  const { view } = renderFields({ canWrite: false, isEditing: true });

  expect(view.queryByRole("textbox")).toBeNull();
  expect(isToolbarToggleDisabled(view)).toBe(true);
});

test("an edit that arrives once the document is read-only is not written", () => {
  const LateEdit = ({ onChange }: StructuredDocumentFieldsProps<Fields>) => (
    <button type="button" onClick={() => onChange({ owner: "Grace" })}>
      Edit late
    </button>
  );
  for (const canWrite of [true, false]) {
    const { view, writes } = renderFields({ canWrite }, LateEdit);
    fireEvent.click(view.getByRole("button", { name: "Edit late" }));
    expect(writes).toHaveLength(canWrite ? 1 : 0);
    view.unmount();
  }
});

test("a document that is still loading cannot be edited yet", () => {
  const { view } = renderFields({ isEditing: true, ready: false });
  const owner = view.getByLabelText("Owner") as HTMLInputElement;

  expect(owner.disabled).toBe(true);
  expect(owner.placeholder).toBe("Loading...");
  expect(isToolbarToggleDisabled(view)).toBe(true);
});

test("each app is named after the kind it writes", () => {
  expect(
    [
      CreditCardDocumentApp,
      DriverLicenseDocumentApp,
      InsurancePolicyDocumentApp,
      LicenseDocumentApp,
      PassportDocumentApp,
    ].map((app) => app.displayName),
  ).toEqual([
    "CreditCardDocumentApp",
    "DriversLicenseDocumentApp",
    "InsurancePolicyDocumentApp",
    "LicenseDocumentApp",
    "PassportDocumentApp",
  ]);
});
