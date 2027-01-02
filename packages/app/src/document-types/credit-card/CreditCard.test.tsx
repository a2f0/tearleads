import { expect, test } from "bun:test";
import type { CreditCardDocumentFields } from "@tearleads/app-domain/document-types/credit-card/creditCardDocument";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { recordClipboardWrites } from "../../../test/helpers/clipboard";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import { CreditCardFields } from "./CreditCard";

const restores = undoAfterEach();

const fields: CreditCardDocumentFields = {
  cardNumber: "4111 1111 1111 1111",
  cvvCode: "123",
  expirationDate: "2028-04",
  issuer: "Bank of Example",
  nameOnCard: "Ada Lovelace",
};

/** What a document written by a broken client could hold. */
const missingFields = {
  cardNumber: undefined,
  cvvCode: null,
  expirationDate: undefined,
  issuer: null,
  nameOnCard: null,
} as unknown as CreditCardDocumentFields;

function getNumberInput(view: RenderResult) {
  return view.getByLabelText("Credit card number") as HTMLInputElement;
}

function renderCreditCardFields(
  overrides: Partial<Parameters<typeof CreditCardFields>[0]> = {},
) {
  return render(
    <CreditCardFields
      disabled={false}
      fields={fields}
      isEditing={false}
      onChange={() => undefined}
      ready
      {...overrides}
    />,
  );
}

function rerenderEditNumber(
  view: ReturnType<typeof renderCreditCardFields>,
  cardNumber: string,
) {
  view.rerender(
    <CreditCardFields
      disabled={false}
      fields={{ ...fields, cardNumber }}
      isEditing
      onChange={() => undefined}
      ready
    />,
  );
}

test("read mode renders masked card details without editable inputs", () => {
  const view = renderCreditCardFields();

  expect(view.getByText("Bank of Example")).toBeTruthy();
  expect(view.getByText("**** **** **** 1111")).toBeTruthy();
  expect(view.getByText("Ada Lovelace")).toBeTruthy();
  expect(view.getByText("2028-04")).toBeTruthy();
  expect(view.getByText("***")).toBeTruthy();
  expect(view.queryByLabelText("Credit card number")).toBeNull();
  expect(view.queryByLabelText("Credit card CVV code")).toBeNull();
});

test("read mode tolerates missing card details", () => {
  const view = renderCreditCardFields({ fields: missingFields });

  expect(view.getAllByText("None")).toHaveLength(5);
  expect(view.queryByLabelText("Credit card number")).toBeNull();
});

test("edit mode edits the issuer as plain text", () => {
  const patches: Array<Partial<CreditCardDocumentFields>> = [];
  const view = renderCreditCardFields({
    isEditing: true,
    onChange: (patch) => patches.push(patch),
  });
  const issuer = view.getByLabelText("Credit card issuer") as HTMLInputElement;

  // The issuer names the card in the Explorer, so unlike the number and CVV it
  // is not masked and has no reveal toggle.
  expect(issuer.value).toBe("Bank of Example");
  expect(issuer.type).toBe("text");
  expect(view.queryByLabelText("Show credit card issuer")).toBeNull();

  fireEvent.change(issuer, { target: { value: "Second Bank" } });

  expect(patches).toEqual([{ issuer: "Second Bank" }]);
});

test("edit mode exposes the existing credit card controls", () => {
  const view = renderCreditCardFields({ isEditing: true });
  const inputs = [...view.container.querySelectorAll("input")];

  // Each label belongs to an input of its own.
  expect(new Set(inputs.map((input) => input.id)).size).toBe(5);

  expect(getNumberInput(view).value).toBe("4111 1111 1111 1111");
  expect(
    (view.getByLabelText("Credit card CVV code") as HTMLInputElement).value,
  ).toBe("123");
});

test("an empty card number starts visible and stays visible while entering it", () => {
  const emptyFields = { ...fields, cardNumber: "" };
  const view = renderCreditCardFields({ fields: emptyFields, isEditing: true });
  const cardNumber = getNumberInput(view);

  expect(cardNumber.type).toBe("text");
  expect(cardNumber.getAttribute("spellcheck")).toBe("false");
  expect(cardNumber.getAttribute("autocorrect")).toBe("off");
  expect(cardNumber.getAttribute("autocapitalize")).toBe("off");
  expect(
    (view.getByLabelText("Credit card CVV code") as HTMLInputElement).type,
  ).toBe("password");
  fireEvent.change(cardNumber, { target: { value: "4111" } });
  rerenderEditNumber(view, "4111");
  expect(cardNumber.type).toBe("text");
  fireEvent.click(view.getByLabelText("Hide credit card number"));
  expect(cardNumber.type).toBe("password");
});

test("typing a new number sends the patch and stays visible through the parent update", () => {
  const patches: Array<Partial<CreditCardDocumentFields>> = [];
  function EditableCard() {
    const [currentFields, setCurrentFields] = useState({
      ...fields,
      cardNumber: "",
    });
    return (
      <CreditCardFields
        disabled={false}
        fields={currentFields}
        isEditing
        onChange={(patch) => {
          patches.push(patch);
          setCurrentFields((previous) => ({ ...previous, ...patch }));
        }}
        ready
      />
    );
  }
  const view = render(<EditableCard />);
  const cardNumber = getNumberInput(view);
  fireEvent.change(cardNumber, { target: { value: "4111" } });

  expect(patches).toEqual([{ cardNumber: "4111" }]);
  expect(cardNumber.value).toBe("4111");
  expect(cardNumber.type).toBe("text");
});

test("a card number loaded after the edit form mounts stays masked", () => {
  const view = renderCreditCardFields({
    fields: { ...fields, cardNumber: "" },
    isEditing: true,
    ready: false,
  });
  const cardNumber = getNumberInput(view);
  expect(cardNumber.type).toBe("password");

  rerenderEditNumber(view, fields.cardNumber);
  expect(cardNumber.type).toBe("password");
});

test("a saved number arriving after an empty card is ready stays masked", () => {
  const view = renderCreditCardFields({
    fields: { ...fields, cardNumber: "" },
    isEditing: true,
  });
  const cardNumber = getNumberInput(view);
  expect(cardNumber.type).toBe("text");

  rerenderEditNumber(view, fields.cardNumber);
  expect(cardNumber.type).toBe("password");
});

test("a newly synced number re-masks a manually revealed saved number", () => {
  const view = renderCreditCardFields({ isEditing: true });
  const cardNumber = getNumberInput(view);
  fireEvent.click(view.getByLabelText("Show credit card number"));
  expect(cardNumber.type).toBe("text");

  const syncedNumber = "5555 5555 5555 4444";
  rerenderEditNumber(view, syncedNumber);
  expect(cardNumber.type).toBe("password");

  fireEvent.change(cardNumber, { target: { value: "5555 5555 5555 444" } });
  rerenderEditNumber(view, "5555 5555 5555 444");
  expect(cardNumber.type).toBe("password");
});

test("a previous reveal does not return when a saved number returns", () => {
  const view = renderCreditCardFields({ isEditing: true });
  const cardNumber = getNumberInput(view);
  fireEvent.click(view.getByLabelText("Show credit card number"));
  expect(cardNumber.type).toBe("text");

  rerenderEditNumber(view, "5555 5555 5555 4444");
  expect(cardNumber.type).toBe("password");

  rerenderEditNumber(view, fields.cardNumber);
  expect(cardNumber.type).toBe("password");
});

test("a reveal does not return after an edited number is reverted and reapplied", () => {
  const view = renderCreditCardFields({ isEditing: true });
  const cardNumber = getNumberInput(view);
  fireEvent.click(view.getByLabelText("Show credit card number"));
  expect(cardNumber.type).toBe("text");

  const editedNumber = "4111 1111 1111 111";
  fireEvent.change(cardNumber, { target: { value: editedNumber } });
  rerenderEditNumber(view, editedNumber);
  expect(cardNumber.type).toBe("text");

  rerenderEditNumber(view, fields.cardNumber);
  expect(cardNumber.type).toBe("password");
  rerenderEditNumber(view, editedNumber);
  expect(cardNumber.type).toBe("password");
});

test("editing a masked saved number keeps it masked", () => {
  const view = renderCreditCardFields({ isEditing: true });
  const cardNumber = getNumberInput(view);
  expect(cardNumber.type).toBe("password");

  fireEvent.change(cardNumber, { target: { value: "4111 1111 1111 111" } });
  rerenderEditNumber(view, "4111 1111 1111 111");
  expect(cardNumber.type).toBe("password");
});

test("read mode reveals the card number and CVV independently", () => {
  const view = renderCreditCardFields();

  fireEvent.click(view.getByLabelText("Show credit card number"));

  expect(view.getByText("4111 1111 1111 1111")).toBeTruthy();
  expect(view.getByText("***")).toBeTruthy();

  fireEvent.click(view.getByLabelText("Show credit card CVV code"));

  expect(view.getByText("123")).toBeTruthy();
  expect(view.queryByText("**** **** **** 1111")).toBeNull();
});

test("read mode re-masks a revealed card number", () => {
  const view = renderCreditCardFields();

  fireEvent.click(view.getByLabelText("Show credit card number"));
  fireEvent.click(view.getByLabelText("Hide credit card number"));

  expect(view.getByText("**** **** **** 1111")).toBeTruthy();
  expect(view.queryByText("4111 1111 1111 1111")).toBeNull();
});

test("read mode omits reveal toggles for missing card details", () => {
  const view = renderCreditCardFields({ fields: missingFields });

  expect(view.queryByLabelText("Show credit card number")).toBeNull();
  expect(view.queryByLabelText("Show credit card CVV code")).toBeNull();
  expect(view.queryByLabelText("Copy credit card number")).toBeNull();
  expect(view.queryByLabelText("Copy credit card CVV code")).toBeNull();
});

// The copied acknowledgement lands a microtask after the click, so awaiting it
// both asserts the feedback and settles the state update inside `act`.
async function clickCopy(
  view: ReturnType<typeof render>,
  label: string,
): Promise<void> {
  const button = view.getByLabelText(label);
  fireEvent.click(button);
  await waitFor(() => {
    expect(button.getAttribute("title")).toBe("Copied to clipboard");
  });
}

test("read mode copies the stored value while it stays masked", async () => {
  const copied = recordClipboardWrites(restores);
  const view = renderCreditCardFields();

  await clickCopy(view, "Copy credit card number");
  await clickCopy(view, "Copy credit card CVV code");

  // The mask is what the row shows; the clipboard gets the real value, and the
  // copy does not reveal the field on its way out.
  expect(copied).toEqual(["4111 1111 1111 1111", "123"]);
  expect(view.getByText("**** **** **** 1111")).toBeTruthy();
  expect(view.getByLabelText("Show credit card number")).toBeTruthy();
});

test("edit mode copies the value beside each reveal toggle", async () => {
  const copied = recordClipboardWrites(restores);
  const view = renderCreditCardFields({ isEditing: true });

  await clickCopy(view, "Copy credit card number");
  await clickCopy(view, "Copy credit card CVV code");

  expect(copied).toEqual(["4111 1111 1111 1111", "123"]);
  expect(getNumberInput(view).type).toBe("password");
});

test("edit mode disables copy for an empty field and while not writable", () => {
  const emptyView = renderCreditCardFields({
    fields: { ...fields, cvvCode: "" },
    isEditing: true,
  });

  expect(
    (emptyView.getByLabelText("Copy credit card CVV code") as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  // The slot is held rather than dropped, so the eye does not shift sideways as
  // a value is typed in.
  expect(emptyView.getByLabelText("Show credit card CVV code")).toBeTruthy();

  cleanup();
  const disabledView = renderCreditCardFields({
    disabled: true,
    isEditing: true,
  });

  expect(
    (
      disabledView.getByLabelText(
        "Copy credit card number",
      ) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});

test("edit mode toggles the sensitive inputs between password and text", () => {
  const view = renderCreditCardFields({ isEditing: true });
  const cardNumber = getNumberInput(view);
  const cvvCode = view.getByLabelText(
    "Credit card CVV code",
  ) as HTMLInputElement;

  expect(cardNumber.type).toBe("password");
  expect(cvvCode.type).toBe("password");

  fireEvent.click(view.getByLabelText("Show credit card number"));
  fireEvent.click(view.getByLabelText("Show credit card CVV code"));

  expect(cardNumber.type).toBe("text");
  expect(cvvCode.type).toBe("text");
});

test("edit mode reveal toggles follow the disabled state", () => {
  const view = renderCreditCardFields({ disabled: true, isEditing: true });

  expect(
    (view.getByLabelText("Show credit card number") as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});
