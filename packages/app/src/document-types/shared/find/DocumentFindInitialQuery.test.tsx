import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { NoteEditorFields } from "../../note/NoteEditorFields";
import type { PdfFindEventBus } from "../file/pdfFindBridge";
import { usePdfDocumentFind } from "../file/usePdfDocumentFind";
import {
  StructuredDocument,
  StructuredDocumentReadFields,
} from "../structured/StructuredDocument";
import {
  type DocumentFindInitialQueryContextValue,
  DocumentFindInitialQueryProvider,
  normalizeSearchQueryForDocumentFind,
} from "./DocumentFindInitialQuery";

afterEach(cleanup);

test("normalizeSearchQueryForDocumentFind trims, collapses newlines, and unwraps single quote pairs", () => {
  expect(normalizeSearchQueryForDocumentFind("")).toBe("");
  expect(normalizeSearchQueryForDocumentFind("   \n\t  ")).toBe("");
  expect(normalizeSearchQueryForDocumentFind('""')).toBe("");
  expect(normalizeSearchQueryForDocumentFind("  quarterly roadmap  ")).toBe(
    "quarterly roadmap",
  );
  expect(normalizeSearchQueryForDocumentFind('"quarterly roadmap"')).toBe(
    "quarterly roadmap",
  );
  expect(normalizeSearchQueryForDocumentFind("'quarterly roadmap'")).toBe(
    "quarterly roadmap",
  );
  expect(normalizeSearchQueryForDocumentFind("line one\nline two")).toBe(
    "line one line two",
  );
  expect(normalizeSearchQueryForDocumentFind('"alpha" "beta"')).toBe(
    '"alpha" "beta"',
  );
});

test("NoteEditorFields opens Find from initial query without autofocusing editor and consumes once", async () => {
  const consumed: number[] = [];

  function Harness() {
    const [request, setRequest] = useState<{
      query: string;
      requestId: number;
    } | null>({ query: "roadmap", requestId: 1 });
    const [ready, setReady] = useState(false);
    const [text, setText] = useState("");
    const fileInputRef = useRef<HTMLInputElement>(null);

    const contextValue: DocumentFindInitialQueryContextValue = {
      consume: (id) => {
        consumed.push(id);
        setRequest((current) => (current?.requestId === id ? null : current));
      },
      request,
    };

    return (
      <div>
        <button
          onClick={() => {
            setText("Intro line\nQuarterly roadmap target\nFooter line");
            setReady(true);
          }}
          type="button"
        >
          Finish loading note
        </button>
        <DocumentFindInitialQueryProvider value={contextValue}>
          <NoteEditorFields
            attachments={[]}
            attachmentStatusBySlotId={{}}
            attachmentStorageKeyBySlotId={{}}
            canAttach={false}
            dragActive={false}
            fileInputId="note-init-find-file"
            fileInputRef={fileInputRef}
            handleDownloadAttachment={() => undefined}
            handleDragEnter={() => undefined}
            handleDragLeave={() => undefined}
            handleDragOver={() => undefined}
            handleDrop={() => undefined}
            handleRemoveAttachment={() => undefined}
            handleSelectedFiles={() => undefined}
            imageUrlBySlotId={{}}
            ready={ready}
            readOnly={false}
            setText={setText}
            syncing={false}
            text={text}
          />
        </DocumentFindInitialQueryProvider>
      </div>
    );
  }

  const view = render(<Harness />);
  const findInput = view.getByLabelText("Find text") as HTMLInputElement;
  expect(findInput.value).toBe("roadmap");
  expect(document.activeElement).toBe(findInput);

  await waitFor(() => {
    expect(consumed).toEqual([1]);
  });

  // Hydrating the note body matches the query without letting editor auto-focus
  // steal focus away from the Find input.
  fireEvent.click(view.getByRole("button", { name: "Finish loading note" }));
  expect(view.getByText("1 of 1")).toBeTruthy();
  expect(document.activeElement).toBe(findInput);

  // Closing Find does not reopen on subsequent renders.
  fireEvent.keyDown(findInput, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
});

test("StructuredDocument opens Find from initial query, scrolls first hydrated match, and consumes once", async () => {
  const consumed: number[] = [];
  const scrolledElements: HTMLElement[] = [];

  function Harness() {
    const [request, setRequest] = useState<{
      query: string;
      requestId: number;
    } | null>({ query: "acme", requestId: 7 });
    const [loaded, setLoaded] = useState(false);

    return (
      <div>
        <button onClick={() => setLoaded(true)} type="button">
          Load fields
        </button>
        <DocumentFindInitialQueryProvider
          value={{
            consume: (id) => {
              consumed.push(id);
              setRequest((current) =>
                current?.requestId === id ? null : current,
              );
            },
            request,
          }}
        >
          <StructuredDocument
            fields={
              loaded ? (
                <StructuredDocumentReadFields
                  fields={[{ label: "Issuer", value: "Acme Bank" }]}
                />
              ) : (
                <p>Loading…</p>
              )
            }
          />
        </DocumentFindInitialQueryProvider>
      </div>
    );
  }

  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function recordScroll() {
    scrolledElements.push(this);
  };
  try {
    const view = render(<Harness />);
    const findInput = view.getByLabelText("Find text") as HTMLInputElement;
    expect(findInput.value).toBe("acme");
    expect(view.getByText("No matches")).toBeTruthy();

    await waitFor(() => {
      expect(consumed).toEqual([7]);
    });

    fireEvent.click(view.getByRole("button", { name: "Load fields" }));
    await waitFor(() => {
      expect(view.getByText("1 of 1")).toBeTruthy();
    });
    expect(scrolledElements.length).toBeGreaterThan(0);

    fireEvent.keyDown(findInput, { key: "Escape" });
    expect(view.queryByLabelText("Find text")).toBeNull();
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  }
});

test("usePdfDocumentFind waits until PDF is ready before dispatching initial search and consuming", async () => {
  const dispatched: Array<{ name: string; payload: unknown }> = [];
  const consume = mock((_id: number) => undefined);
  const eventBus: PdfFindEventBus = {
    dispatch(name, payload) {
      dispatched.push({ name, payload });
    },
    off() {},
    on() {},
  };

  function PdfFindProbe({ disabled }: { disabled: boolean }) {
    const containerRef = useRef<HTMLDivElement>(null);
    const pagesRef = useRef<HTMLDivElement>(null);
    const viewportRef = useRef<HTMLDivElement>(null);
    const eventBusRef = useRef<PdfFindEventBus | null>(eventBus);
    const { find } = usePdfDocumentFind({
      containerRef,
      disabled,
      documentKey: "pdf-1",
      eventBusRef,
      pagesRef,
      viewportRef,
    });
    return (
      <div ref={containerRef}>
        <span data-testid="pdf-find-state">
          {find.isOpen ? `open:${find.query}` : "closed"}
        </span>
      </div>
    );
  }

  const contextValue: DocumentFindInitialQueryContextValue = {
    consume,
    request: { query: "invoice", requestId: 3 },
  };

  const view = render(
    <DocumentFindInitialQueryProvider value={contextValue}>
      <PdfFindProbe disabled />
    </DocumentFindInitialQueryProvider>,
  );

  expect(view.getByTestId("pdf-find-state").textContent).toBe("closed");
  expect(dispatched).toEqual([]);
  expect(consume).not.toHaveBeenCalled();

  view.rerender(
    <DocumentFindInitialQueryProvider value={contextValue}>
      <PdfFindProbe disabled={false} />
    </DocumentFindInitialQueryProvider>,
  );

  await waitFor(() => {
    expect(view.getByTestId("pdf-find-state").textContent).toBe("open:invoice");
  });
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]?.name).toBe("find");
  expect(consume).toHaveBeenCalledTimes(1);
  expect(consume).toHaveBeenCalledWith(3);
});
