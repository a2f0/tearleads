import { afterEach, expect, test } from "bun:test";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ContextType } from "react";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import { CreditCardFields } from "../../credit-card/CreditCard";
import { EnvFileVariableReadValue } from "../../env-file/EnvFileVariableReadValue";
import { PasscodeSecretReadRow } from "../../passcode/PasscodeValues";
import {
  StructuredDocument,
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
} from "./StructuredDocument";

afterEach(cleanup);

test("StructuredDocument finds, steps, wraps, matches case, toggles from toolbar, and restores focus on Escape", async () => {
  const view = render(
    <WindowMenuProvider>
      <WindowToolBar />
      <StructuredDocument
        fields={
          <StructuredDocumentReadFields
            fields={[
              { label: "Issuer", value: "Acme Bank" },
              { label: "Account", value: "ACME-4200" },
              { label: "Notes", value: "Primary acme card" },
            ]}
          />
        }
      />
    </WindowMenuProvider>,
  );

  const findToggle = await waitFor(() =>
    view.getByRole("button", { name: "Find" }),
  );
  fireEvent.click(findToggle);

  const input = view.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "acme" } });
  expect(view.getByText("1 of 3")).toBeTruthy();

  const matchedElements = view.container.querySelectorAll(
    '[data-dom-find-match="true"]',
  );
  expect(matchedElements).toHaveLength(3);
  expect(matchedElements[0]?.getAttribute("data-dom-find-active")).toBe("true");

  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByText("2 of 3")).toBeTruthy();
  expect(matchedElements[1]?.getAttribute("data-dom-find-active")).toBe("true");

  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByText("3 of 3")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByText("1 of 3")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Match case" }));
  expect(view.getByText("1 of 1")).toBeTruthy();

  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(
    view.container.querySelectorAll('[data-dom-find-match="true"]'),
  ).toHaveLength(0);
  expect(document.activeElement).toBe(
    view.container.querySelector(".structured-document"),
  );
});

test("skips masked passcode secrets and mask characters until explicitly revealed, and clears when hidden", async () => {
  const view = render(
    <StructuredDocument
      fields={
        <dl>
          <PasscodeSecretReadRow
            label="Password"
            revealLabel="password"
            value="hunter2-secret"
          />
        </dl>
      }
    />,
  );

  const root = view.container.querySelector<HTMLElement>(
    ".structured-document",
  );
  expect(root).not.toBeNull();
  if (!root) {
    return;
  }

  fireEvent.keyDown(root, { key: "f", metaKey: true });
  const input = view.getByLabelText("Find text") as HTMLInputElement;

  // Neither the hidden secret nor the bullet mask matches while masked.
  fireEvent.change(input, { target: { value: "••••" } });
  expect(view.getByText("No matches")).toBeTruthy();

  fireEvent.change(input, { target: { value: "hunter2" } });
  expect(view.getByText("No matches")).toBeTruthy();

  // Revealing the secret makes it searchable via live DOM rescan.
  fireEvent.click(view.getByRole("button", { name: "Show password" }));
  await waitFor(() => {
    expect(view.getByText("1 of 1")).toBeTruthy();
  });

  // Hiding the secret removes the match immediately.
  fireEvent.click(view.getByRole("button", { name: "Hide password" }));
  await waitFor(() => {
    expect(view.getByText("No matches")).toBeTruthy();
  });
});

test("skips masked env file values and credit card secrets until revealed", async () => {
  const view = render(
    <StructuredDocument
      fields={
        <div>
          <EnvFileVariableReadValue
            index={0}
            variable={{
              createdAt: "",
              createdBy: "",
              createdByPeer: null,
              fieldEditors: {},
              id: "env-1",
              key: "API_TOKEN",
              updatedAt: "",
              updatedBy: "",
              updatedByPeer: null,
              value: "tok_live_9876",
            }}
          />
          <CreditCardFields
            fields={{
              cardNumber: "4111 2222 3333 4444",
              cvvCode: "789",
              expirationDate: "2030-05",
              issuer: "Bank",
              nameOnCard: "Ada",
            }}
            inputIds={{
              cardNumber: "cc-num",
              cvvCode: "cc-cvv",
              expirationDate: "cc-exp",
              issuer: "cc-issuer",
              nameOnCard: "cc-name",
            }}
            isEditing={false}
            onChange={() => undefined}
            ready
          />
        </div>
      }
    />,
  );

  const root = view.container.querySelector<HTMLElement>(
    ".structured-document",
  );
  expect(root).not.toBeNull();
  if (!root) {
    return;
  }

  fireEvent.keyDown(root, { ctrlKey: true, key: "f" });
  const input = view.getByLabelText("Find text") as HTMLInputElement;

  // Masked env suffix, masked asterisks, masked card digits, and CVV stay skipped.
  for (const maskedQuery of ["9876", "****", "4444", "789"]) {
    fireEvent.change(input, { target: { value: maskedQuery } });
    expect(view.getByText("No matches")).toBeTruthy();
  }

  // Revealing the env variable makes its value searchable.
  fireEvent.change(input, { target: { value: "tok_live_9876" } });
  expect(view.getByText("No matches")).toBeTruthy();
  fireEvent.click(
    view.getByRole("button", { name: "Show Env variable 1 value" }),
  );
  await waitFor(() => {
    expect(view.getByText("1 of 1")).toBeTruthy();
  });

  // Revealing the credit card number makes it searchable.
  fireEvent.change(input, { target: { value: "4111 2222" } });
  expect(view.getByText("No matches")).toBeTruthy();
  fireEvent.click(
    view.getByRole("button", { name: "Show credit card number" }),
  );
  await waitFor(() => {
    expect(view.getByText("1 of 1")).toBeTruthy();
  });
});

test("skips editable input controls and closes Find on Escape without stealing focus from an edit input", () => {
  const view = render(
    <StructuredDocument
      fields={
        <StructuredDocumentFields>
          <StructuredDocumentField inputId="title-input" label="Document Title">
            <input
              defaultValue="needle inside input"
              id="title-input"
              type="text"
            />
          </StructuredDocumentField>
        </StructuredDocumentFields>
      }
    />,
  );

  const textInput = view.getByLabelText("Document Title") as HTMLInputElement;
  textInput.focus();
  fireEvent.keyDown(textInput, { key: "f", metaKey: true });

  const findInput = view.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(findInput, { target: { value: "needle" } });
  expect(view.getByText("No matches")).toBeTruthy();

  textInput.focus();
  fireEvent.keyDown(textInput, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(textInput);
  expect(textInput.value).toBe("needle inside input");
});

test("findEnabled={false} disables StructuredDocument find shortcut and toolbar action", () => {
  const view = render(
    <WindowMenuProvider>
      <WindowToolBar />
      <StructuredDocument
        fields={
          <StructuredDocumentReadFields
            fields={[{ label: "File", value: "alpha.json" }]}
          />
        }
        findEnabled={false}
      />
    </WindowMenuProvider>,
  );

  expect(view.queryByRole("button", { name: "Find" })).toBeNull();
  const root = view.container.querySelector<HTMLElement>(
    ".structured-document",
  );
  expect(root).not.toBeNull();
  if (root) {
    fireEvent.keyDown(root, { key: "f", metaKey: true });
  }
  expect(view.queryByLabelText("Find text")).toBeNull();
});

test("preserves the active match when a DOM update reveals a match above it", async () => {
  const view = render(
    <StructuredDocument
      fields={
        <div>
          <dl>
            <PasscodeSecretReadRow
              label="Password"
              revealLabel="password"
              value="alpha-secret"
            />
          </dl>
          <p data-testid="lower-match">alpha-visible</p>
        </div>
      }
    />,
  );

  const root = view.container.querySelector<HTMLElement>(
    ".structured-document",
  );
  expect(root).not.toBeNull();
  if (!root) {
    return;
  }

  fireEvent.keyDown(root, { key: "f", metaKey: true });
  const input = view.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "alpha" } });
  expect(view.getByText("1 of 1")).toBeTruthy();
  const lowerMatch = view.getByTestId("lower-match");
  expect(lowerMatch.getAttribute("data-dom-find-active")).toBe("true");

  // Revealing the secret above inserts match 0; the active match stays on the
  // lower paragraph (now match 2 of 2) instead of jumping upward.
  fireEvent.click(view.getByRole("button", { name: "Show password" }));
  await waitFor(() => {
    expect(view.getByText("2 of 2")).toBeTruthy();
  });
  expect(lowerMatch.getAttribute("data-dom-find-active")).toBe("true");
});

test("closes Find when switching documents or disabling findEnabled", () => {
  type ActiveDocumentStore = NonNullable<ContextType<typeof DocumentContext>>;
  const firstDoc = {} as ActiveDocumentStore;
  const secondDoc = {} as ActiveDocumentStore;
  const fields = (
    <StructuredDocumentReadFields
      fields={[{ label: "Name", value: "alpha" }]}
    />
  );

  const view = render(
    <DocumentContext.Provider value={firstDoc}>
      <StructuredDocument fields={fields} findEnabled />
    </DocumentContext.Provider>,
  );

  const root = view.container.querySelector<HTMLElement>(
    ".structured-document",
  );
  expect(root).not.toBeNull();
  if (!root) {
    return;
  }

  fireEvent.keyDown(root, { key: "f", metaKey: true });
  expect(view.getByLabelText("Find text")).toBeTruthy();

  // Switching active DocumentContext closes Find immediately.
  view.rerender(
    <DocumentContext.Provider value={secondDoc}>
      <StructuredDocument fields={fields} findEnabled />
    </DocumentContext.Provider>,
  );
  expect(view.queryByLabelText("Find text")).toBeNull();

  // Reopen, then disable findEnabled and re-enable it: Find stays closed.
  fireEvent.keyDown(root, { key: "f", metaKey: true });
  expect(view.getByLabelText("Find text")).toBeTruthy();

  view.rerender(
    <DocumentContext.Provider value={secondDoc}>
      <StructuredDocument fields={fields} findEnabled={false} />
    </DocumentContext.Provider>,
  );
  expect(view.queryByLabelText("Find text")).toBeNull();

  view.rerender(
    <DocumentContext.Provider value={secondDoc}>
      <StructuredDocument fields={fields} findEnabled />
    </DocumentContext.Provider>,
  );
  expect(view.queryByLabelText("Find text")).toBeNull();
});
