import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { useModalEscapeAndFocusRestore } from "../../../components/mini-app/MiniAppLayout";
import { DocumentFindBar } from "../find/DocumentFindBar";
import {
  PDF_FIND_STATE,
  type PdfFindEventBus,
  parsePdfFindMatchesUpdate,
} from "./pdfFindBridge";
import { usePdfDocumentFind } from "./usePdfDocumentFind";

afterEach(cleanup);

function createRecordingBus() {
  const dispatched: Array<{ data: Record<string, unknown>; name: string }> = [];
  const bus: PdfFindEventBus = {
    dispatch: (name, data) => {
      dispatched.push({ data, name });
    },
    off: () => undefined,
    on: () => undefined,
  };
  return { bus, dispatched };
}

function PdfFindHarness(props: {
  readonly bus: PdfFindEventBus;
  readonly disabled?: boolean;
  readonly documentKey?: string;
  readonly onModalClose?: () => void;
  readonly registerEmit?: (
    emit: (rawEvent: Record<string, unknown>) => void,
  ) => void;
}) {
  const widgetRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const eventBusRef = useRef<PdfFindEventBus | null>(props.bus);
  eventBusRef.current = props.bus;

  const { find, handleFindMatchesUpdate } = usePdfDocumentFind({
    containerRef: widgetRef,
    disabled: props.disabled ?? false,
    documentKey: props.documentKey ?? "doc-1",
    eventBusRef,
    pagesRef,
    viewportRef,
  });

  props.registerEmit?.((raw) => {
    const parsed = parsePdfFindMatchesUpdate(raw);
    if (parsed) {
      handleFindMatchesUpdate(parsed);
    }
  });

  const content = (
    <section ref={widgetRef}>
      <button
        aria-label="Find"
        aria-pressed={find.isOpen}
        disabled={props.disabled}
        onClick={find.toggle}
        type="button"
      >
        Find
      </button>
      {find.isOpen ? (
        <DocumentFindBar
          activeIndex={find.activeIndex}
          focusRevision={find.focusRevision}
          matchCase={find.matchCase}
          matchCount={find.matchCount}
          onClose={find.close}
          onNext={find.next}
          onPrevious={find.previous}
          onQueryChange={find.setQuery}
          onToggleMatchCase={find.toggleMatchCase}
          pending={find.pending}
          query={find.query}
        />
      ) : null}
      <div data-testid="pdf-viewport" ref={viewportRef} tabIndex={-1}>
        <div ref={pagesRef} />
      </div>
    </section>
  );

  if (props.onModalClose) {
    return <ModalWrapper onClose={props.onModalClose}>{content}</ModalWrapper>;
  }
  return content;
}

function ModalWrapper(props: {
  readonly children: React.ReactNode;
  readonly onClose: () => void;
}) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(props.onClose, closeButtonRef);
  return (
    <div aria-modal="true" role="dialog">
      <button ref={closeButtonRef} type="button">
        Close modal
      </button>
      {props.children}
    </div>
  );
}

test("drives PDFFindController search, Searching state, stepping, case toggle, and scanned-PDF zero hits", () => {
  const { bus, dispatched } = createRecordingBus();
  let emit: ((raw: Record<string, unknown>) => void) | undefined;
  const view = render(
    <PdfFindHarness
      bus={bus}
      registerEmit={(fn) => {
        emit = fn;
      }}
    />,
  );

  const viewport = view.getByTestId("pdf-viewport");
  fireEvent.keyDown(viewport, { key: "f", metaKey: true });

  const input = view.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "receipt" } });
  expect(view.getByText("Searching…")).toBeTruthy();

  act(() => {
    emit?.({
      matchesCount: { current: 1, total: 4 },
      state: PDF_FIND_STATE.FOUND,
    });
  });
  expect(view.getByText("1 of 4")).toBeTruthy();

  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  fireEvent.click(view.getByRole("button", { name: "Match case" }));

  // Simulate scanned PDF with no text layer returning NOT_FOUND.
  act(() => {
    emit?.({
      matchesCount: { current: 0, total: 0 },
      state: PDF_FIND_STATE.NOT_FOUND,
    });
  });
  expect(view.getByText("No matches")).toBeTruthy();

  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(viewport);

  expect(dispatched.map((entry) => entry.name)).toEqual([
    "find",
    "find",
    "find",
    "find",
    "findbarclose",
  ]);
  expect(dispatched[1]?.data).toMatchObject({
    findPrevious: false,
    type: "again",
  });
  expect(dispatched[2]?.data).toMatchObject({
    findPrevious: true,
    type: "again",
  });
  expect(dispatched[3]?.data).toMatchObject({
    caseSensitive: true,
    type: "casesensitivitychange",
  });
});

test("stays disabled while password-locked and closes Find before an enclosing preview modal on Escape", () => {
  const { bus } = createRecordingBus();
  let modalClosed = 0;
  const view = render(
    <PdfFindHarness
      bus={bus}
      disabled
      onModalClose={() => {
        modalClosed += 1;
      }}
    />,
  );

  // Disabled while password-locked: Cmd+F does nothing.
  fireEvent.keyDown(view.getByTestId("pdf-viewport"), {
    key: "f",
    metaKey: true,
  });
  expect(view.queryByLabelText("Find text")).toBeNull();

  // Unlocked: Cmd+F opens Find inside the modal.
  view.rerender(
    <PdfFindHarness
      bus={bus}
      disabled={false}
      onModalClose={() => {
        modalClosed += 1;
      }}
    />,
  );
  fireEvent.keyDown(view.getByTestId("pdf-viewport"), {
    key: "f",
    metaKey: true,
  });
  expect(view.getByLabelText("Find text")).toBeTruthy();

  // First Escape closes Find bar without dismissing the modal.
  const caseButton = view.getByRole("button", { name: "Match case" });
  caseButton.focus();
  fireEvent.keyDown(caseButton, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(modalClosed).toBe(0);

  // Second Escape now dismisses the enclosing preview modal.
  fireEvent.keyDown(view.getByTestId("pdf-viewport"), { key: "Escape" });
  expect(modalClosed).toBe(1);
});

test("closes Find when the PDF document changes", () => {
  const { bus } = createRecordingBus();
  const view = render(<PdfFindHarness bus={bus} documentKey="pdf-a" />);

  fireEvent.click(view.getByRole("button", { name: "Find" }));
  expect(view.getByLabelText("Find text")).toBeTruthy();

  view.rerender(<PdfFindHarness bus={bus} documentKey="pdf-b" />);
  expect(view.queryByLabelText("Find text")).toBeNull();
});

test("ignores stale or post-clear PDFFindController match updates", () => {
  const { bus } = createRecordingBus();
  let emit: ((raw: Record<string, unknown>) => void) | undefined;
  const view = render(
    <PdfFindHarness
      bus={bus}
      registerEmit={(fn) => {
        emit = fn;
      }}
    />,
  );

  fireEvent.click(view.getByRole("button", { name: "Find" }));
  const input = view.getByLabelText("Find text");
  fireEvent.change(input, { target: { value: "fresh" } });

  // Late response from a previous query must not overwrite current state.
  act(() => {
    emit?.({
      matchesCount: { current: 1, total: 9 },
      rawQuery: "stale",
      state: PDF_FIND_STATE.FOUND,
    });
  });
  expect(view.getByText("Searching…")).toBeTruthy();

  // Clearing the query ignores any trailing PDF.js FOUND callback.
  fireEvent.change(input, { target: { value: "" } });
  act(() => {
    emit?.({
      matchesCount: { current: 1, total: 9 },
      rawQuery: "fresh",
      state: PDF_FIND_STATE.FOUND,
    });
  });
  expect(view.queryByText("1 of 9")).toBeNull();
});
