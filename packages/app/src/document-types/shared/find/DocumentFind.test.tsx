import { afterEach, expect, test } from "bun:test";
import type { JsonFileDocumentFields } from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { type ReactNode, useRef, useState } from "react";
import { JsonFileFields } from "../../json-file/JsonFileDocument";
import type { PdfFindEventBus } from "../file/pdfFindBridge";
import { usePdfDocumentFind } from "../file/usePdfDocumentFind";
import {
  StructuredDocument,
  StructuredDocumentReadFields,
} from "../structured/StructuredDocument";
import { DocumentFind } from "./DocumentFind";
import {
  DocumentFindHeaderSlotProvider,
  DocumentFindInBody,
} from "./DocumentFindScope";

afterEach(cleanup);

// A pane whose header holds the document's Find controls, as Explorer's does.
function HeaderHost({
  children,
  compact = false,
}: {
  readonly children: ReactNode;
  readonly compact?: boolean | undefined;
}) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <WindowMenuProvider>
      <WindowToolBar />
      <div data-testid="pane-header" ref={setSlot} />
      <div data-testid="pane-body">
        <DocumentFindHeaderSlotProvider compact={compact} target={slot}>
          {children}
        </DocumentFindHeaderSlotProvider>
      </div>
    </WindowMenuProvider>
  );
}

const acmeFields = (
  <StructuredDocumentReadFields
    fields={[
      { label: "Issuer", value: "Acme Bank" },
      { label: "Account", value: "ACME-4200" },
      { label: "Notes", value: "Primary acme card" },
    ]}
  />
);

test("a header slot keeps Find's box in the header: typing opens Find and Escape empties the box", () => {
  const view = render(
    <HeaderHost>
      <StructuredDocument fields={acmeFields} />
    </HeaderHost>,
  );
  const header = within(view.getByTestId("pane-header"));
  const input = header.getByLabelText("Find text") as HTMLInputElement;
  // The box replaces the toolbar toggle and the bar atop the document.
  expect(view.queryByRole("button", { name: "Find" })).toBeNull();
  expect(
    within(view.getByTestId("pane-body")).queryByLabelText("Find text"),
  ).toBeNull();
  // Closed, the box is a bare search field, and tabbing into it leaves Find
  // closed.
  act(() => input.focus());
  expect(header.queryByRole("button", { name: "Next match" })).toBeNull();

  // Typing opens Find on the typed text, with the caret after it.
  fireEvent.change(input, { target: { value: "a" } });
  expect(header.getByRole("button", { name: "Next match" })).toBeTruthy();
  expect(input.value).toBe("a");
  expect(input.selectionStart).toBe(1);
  fireEvent.change(input, { target: { value: "acme" } });
  expect(header.getByText("1 of 3")).toBeTruthy();
  expect(
    view.container.querySelectorAll('[data-dom-find-match="true"]'),
  ).toHaveLength(3);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(header.getByText("2 of 3")).toBeTruthy();

  fireEvent.keyDown(input, { key: "Escape" });
  expect(header.getByLabelText("Find text")).toBe(input);
  expect(input.value).toBe("");
  expect(header.queryByRole("button", { name: "Next match" })).toBeNull();
  expect(
    view.container.querySelectorAll('[data-dom-find-match="true"]'),
  ).toHaveLength(0);
  expect(document.activeElement).toBe(
    view.container.querySelector(".structured-document"),
  );

  // Clicking the box reopens Find on the last query, and so does Enter.
  fireEvent.click(input);
  expect(input.value).toBe("acme");
  expect(header.getByText("1 of 3")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input.value).toBe("");
  act(() => input.focus());
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("acme");
  expect(header.getByText("1 of 3")).toBeTruthy();
});

const jsonFields: JsonFileDocumentFields = { fileName: "config.json" };
const sampleJson =
  '{\n  "alpha": 1,\n  "beta": "ALPHA",\n  "gamma": "alpha"\n}';

function JsonInHeaderHost({ ready }: { readonly ready: boolean }) {
  return (
    <HeaderHost>
      <JsonFileFields
        contentInputId="json-header-find-content"
        fields={jsonFields}
        fileNameInputId="json-header-find-name"
        onChangeFields={() => undefined}
        onChangeText={() => undefined}
        onToggleEditing={() => undefined}
        ready={ready}
        text={sampleJson}
      />
    </HeaderHost>
  );
}

test("Cmd+F in a text document focuses the header box, whose matches mark the document", () => {
  const view = render(<JsonInHeaderHost ready />);
  const header = within(view.getByTestId("pane-header"));
  const input = header.getByLabelText("Find text") as HTMLInputElement;
  const pre = view.container.querySelector<HTMLPreElement>(
    ".json-file-content-view",
  );
  if (!pre) {
    throw new Error("JSON content view did not render");
  }

  fireEvent.keyDown(pre, { key: "f", metaKey: true });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "alpha" } });
  expect(header.getByText("1 of 3")).toBeTruthy();
  expect(pre.querySelectorAll("mark")).toHaveLength(3);

  fireEvent.click(header.getByRole("button", { name: "Close find" }));
  expect(input.value).toBe("");
  expect(pre.querySelectorAll("mark")).toHaveLength(0);
  expect(document.activeElement).toBe(pre);
});

test("the header box waits until the document's Find can open", () => {
  const view = render(<JsonInHeaderHost ready={false} />);
  expect(
    within(view.getByTestId("pane-header")).queryByLabelText("Find text"),
  ).toBeNull();

  view.rerender(<JsonInHeaderHost ready />);
  const header = within(view.getByTestId("pane-header"));
  fireEvent.change(header.getByLabelText("Find text"), {
    target: { value: "alpha" },
  });
  expect(header.getByText("1 of 3")).toBeTruthy();

  // Find that is already open keeps its box, and the close control, while the
  // document is briefly not ready.
  view.rerender(<JsonInHeaderHost ready={false} />);
  expect(header.getByText("1 of 3")).toBeTruthy();
  expect(header.getByRole("button", { name: "Close find" })).toBeTruthy();
});

test("a viewer embedded in a document keeps its Find in its own body", () => {
  const view = render(
    <HeaderHost>
      <DocumentFindInBody>
        <StructuredDocument fields={acmeFields} />
      </DocumentFindInBody>
    </HeaderHost>,
  );
  expect(
    within(view.getByTestId("pane-header")).queryByLabelText("Find text"),
  ).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Find" }));
  expect(
    within(view.getByTestId("pane-body")).getByLabelText("Find text"),
  ).toBeTruthy();
});

// A PDF viewer's Find, minus pdf.js: the bus records the searches it is sent.
function PdfInHeaderHost(props: {
  readonly bus: PdfFindEventBus;
  readonly disabled: boolean;
}) {
  const widgetRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const eventBusRef = useRef<PdfFindEventBus | null>(props.bus);
  const { find } = usePdfDocumentFind({
    containerRef: widgetRef,
    disabled: props.disabled,
    documentKey: "pdf-1",
    eventBusRef,
    pagesRef,
    viewportRef,
  });
  return (
    <HeaderHost>
      <section ref={widgetRef}>
        <DocumentFind find={find} />
        <div data-testid="pdf-viewport" ref={viewportRef} tabIndex={-1}>
          <div ref={pagesRef} />
        </div>
      </section>
    </HeaderHost>
  );
}

test("a PDF's Find searches from the header once its pages can be searched", () => {
  const searchedQueries: unknown[] = [];
  const bus: PdfFindEventBus = {
    dispatch: (_name, { query }) => {
      searchedQueries.push(query);
    },
    off: () => undefined,
    on: () => undefined,
  };
  const view = render(<PdfInHeaderHost bus={bus} disabled />);
  expect(
    within(view.getByTestId("pane-header")).queryByLabelText("Find text"),
  ).toBeNull();

  view.rerender(<PdfInHeaderHost bus={bus} disabled={false} />);
  const header = within(view.getByTestId("pane-header"));
  const input = header.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "receipt" } });
  expect(header.getByText("Searching…")).toBeTruthy();
  expect(searchedQueries).toContain("receipt");

  fireEvent.keyDown(input, { key: "Escape" });
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(view.getByTestId("pdf-viewport"));
});

test("a compact header slot shows a Find toggle and opens the bar in the body on demand", () => {
  const view = render(
    <HeaderHost compact>
      <StructuredDocument fields={acmeFields} />
    </HeaderHost>,
  );
  const header = within(view.getByTestId("pane-header"));
  const body = within(view.getByTestId("pane-body"));
  const toggle = header.getByRole("button", { name: "Find" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  // No persistent search box in the header and no body bar until opened.
  expect(header.queryByLabelText("Find text")).toBeNull();
  expect(body.queryByLabelText("Find text")).toBeNull();
  // Only the single compact header toggle exists (no duplicate toolbar button).
  expect(view.getAllByRole("button", { name: "Find" })).toHaveLength(1);

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  const input = body.getByLabelText("Find text") as HTMLInputElement;
  expect(document.activeElement).toBe(input);

  fireEvent.change(input, { target: { value: "acme" } });
  expect(body.getByText("1 of 3")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(body.getByText("2 of 3")).toBeTruthy();

  // Escape dismisses the in-body bar, resets the toggle, and returns focus.
  fireEvent.keyDown(input, { key: "Escape" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(body.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(
    view.container.querySelector(".structured-document"),
  );

  // Clicking the pressed toggle closes the bar directly.
  fireEvent.click(toggle);
  expect(body.getByLabelText("Find text")).toBeTruthy();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(body.queryByLabelText("Find text")).toBeNull();
});
