import { afterEach, expect, test } from "bun:test";
import type { PassportDocumentFields } from "@tearleads/app-domain/document-types/passport/passportDocument";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import { PassportDocumentFieldsPane, PassportFields } from "./Passport";

afterEach(cleanup);

const fields: PassportDocumentFields = {
  expirationDate: "2032-10-15",
  fullName: "Ada Lovelace",
  issuingCountry: "United Kingdom",
  passportNumber: "P1234567",
};

const inputIds = {
  expirationDate: "passport-expiration-date",
  fullName: "passport-full-name",
  issuingCountry: "passport-issuing-country",
  passportNumber: "passport-number",
};

function renderPassportFields(
  overrides: Partial<Parameters<typeof PassportFields>[0]> = {},
) {
  return render(
    <PassportFields
      fields={fields}
      inputIds={inputIds}
      isEditing={false}
      onChange={() => undefined}
      ready
      {...overrides}
    />,
  );
}

test("read mode renders passport details without editable inputs", () => {
  const view = renderPassportFields();

  expect(view.getByText("Ada Lovelace")).toBeTruthy();
  expect(view.getByText("P1234567")).toBeTruthy();
  expect(view.getByText("United Kingdom")).toBeTruthy();
  expect(view.getByText("2032-10-15")).toBeTruthy();
  expect(view.queryByLabelText("Passport full name")).toBeNull();
  expect(view.queryByLabelText("Passport number")).toBeNull();
});

test("edit mode exposes the existing passport controls", () => {
  const view = renderPassportFields({ isEditing: true });

  expect(
    (view.getByLabelText("Passport full name") as HTMLInputElement).value,
  ).toBe("Ada Lovelace");
  expect(
    (view.getByLabelText("Passport number") as HTMLInputElement).value,
  ).toBe("P1234567");
});

test("edit toggle lives in the toolbar, not the document body", () => {
  let toggles = 0;
  const view = render(
    <WithWindowToolbar>
      <PassportDocumentFieldsPane
        canWrite
        fields={fields}
        inputIds={inputIds}
        isEditing={false}
        onToggleEditing={() => {
          toggles += 1;
        }}
        ready
        setStructuredFields={async () => undefined}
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
      <PassportDocumentFieldsPane
        canWrite
        fields={fields}
        inputIds={inputIds}
        isEditing
        onToggleEditing={() => undefined}
        ready
        setStructuredFields={async () => undefined}
      />
    </WithWindowToolbar>,
  );

  expect(view.getByRole("button", { name: "Toolbar Done" })).toBeTruthy();
});

test("toolbar edit action is disabled without write access", () => {
  const view = render(
    <WithWindowToolbar>
      <PassportDocumentFieldsPane
        canWrite={false}
        fields={fields}
        inputIds={inputIds}
        isEditing={false}
        onToggleEditing={() => undefined}
        ready
        setStructuredFields={async () => undefined}
      />
    </WithWindowToolbar>,
  );

  expect(
    (view.getByRole("button", { name: "Toolbar Edit" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});
