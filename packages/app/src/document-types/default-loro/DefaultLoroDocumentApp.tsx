import { useCallback, useContext, useMemo, useRef } from "react";
import {
  DocumentContext,
  useDocument,
} from "../../stores/documents/DocumentsProvider";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import {
  DocumentFindBar,
  type DocumentFindCloseReason,
} from "../shared/find/DocumentFindBar";
import {
  HighlightedTextSpans,
  readElementSelectionText,
  useScrollToActiveFindMatch,
} from "../shared/find/HighlightedTextContent";
import type { TextMatchRange } from "../shared/find/textMatchRanges";
import { useTextDocumentFind } from "../shared/find/useTextDocumentFind";
import {
  StructuredDocument,
  StructuredDocumentReadFields,
} from "../shared/StructuredDocument";
import "./DefaultLoroDocument.css";

interface DefaultLoroDocumentSnapshot {
  documentKind: string;
  fields: Record<string, string>;
  text: string;
}

function sortedFields(
  fields: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function serializeDefaultLoroDocument(input: {
  documentKind: string;
  structuredFields: Readonly<Record<string, string>>;
  text: string;
}): DefaultLoroDocumentSnapshot {
  return {
    documentKind: input.documentKind,
    fields: sortedFields(input.structuredFields),
    text: input.text,
  };
}

export function DefaultLoroDocumentFields(params: {
  readonly documentKind: string;
  readonly ready?: boolean | undefined;
  readonly structuredFields: Readonly<Record<string, string>>;
  readonly text: string;
}) {
  const { documentKind, ready = true, structuredFields, text } = params;
  const activeDocument = useContext(DocumentContext);
  const containerRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const snapshot = useMemo(
    () =>
      serializeDefaultLoroDocument({
        documentKind,
        structuredFields,
        text,
      }),
    [documentKind, structuredFields, text],
  );
  const serialized = useMemo(
    () => JSON.stringify(snapshot, null, 2),
    [snapshot],
  );
  const fieldRows = useMemo(
    () => [
      { label: "Kind", value: snapshot.documentKind },
      ...Object.entries(snapshot.fields).map(([label, value]) => ({
        label,
        value,
      })),
    ],
    [snapshot],
  );
  const getSelectedText = useCallback(
    () => readElementSelectionText(preRef.current),
    [],
  );
  const handleClose = useCallback(
    (_closingMatch: TextMatchRange | null, reason: DocumentFindCloseReason) => {
      if (reason === "bar-escape" || reason === "bar-close") {
        preRef.current?.focus();
      }
    },
    [],
  );
  const find = useTextDocumentFind({
    containerRef,
    disabled: !ready,
    documentKey: activeDocument,
    getSelectedText,
    onClose: handleClose,
    text: serialized,
    toolbarActionId: "default-loro-document-find",
  });
  const showHighlights = find.isOpen && find.matches.length > 0;
  useScrollToActiveFindMatch({
    isOpen: find.isOpen,
    matchHostRef: preRef,
    scrollContainerRef: preRef,
    scrollRevision: find.scrollRevision,
    showHighlights,
  });

  return (
    <div className="default-loro-document-fields" ref={containerRef}>
      <StructuredDocumentReadFields fields={fieldRows} />
      <section className="default-loro-document-serialized">
        <strong>Serialized Data</strong>
        {find.isOpen ? (
          <DocumentFindBar
            activeIndex={find.activeIndex}
            className="default-loro-find-bar"
            focusRevision={find.focusRevision}
            matchCase={find.matchCase}
            matchCount={find.matchCount}
            onClose={find.close}
            onNext={find.next}
            onPrevious={find.previous}
            onQueryChange={find.setQuery}
            onToggleMatchCase={find.toggleMatchCase}
            query={find.query}
            truncated={find.truncated}
          />
        ) : null}
        <pre ref={preRef} tabIndex={-1}>
          {showHighlights ? (
            <HighlightedTextSpans
              activeIndex={find.activeIndex}
              matches={find.matches}
              text={serialized}
            />
          ) : (
            serialized
          )}
        </pre>
      </section>
    </div>
  );
}

function DefaultLoroDocument() {
  const { documentKind, ready, structuredFields, text } = useDocument();

  return (
    <StructuredDocument
      findEnabled={false}
      fields={
        <DefaultLoroDocumentFields
          documentKind={documentKind}
          ready={ready}
          structuredFields={structuredFields}
          text={text}
        />
      }
    />
  );
}

export const DefaultLoroDocumentApp = createDocumentTypeApp(
  undefined,
  DefaultLoroDocument,
);
