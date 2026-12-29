import {
  createContext,
  type PropsWithChildren,
  useContext,
  useMemo,
} from "react";

const DocumentFindSuppressedContext = createContext(false);

/**
 * Suppresses in-document Find shortcuts and per-document toolbar actions (Find
 * and inline Blame) for embedded read-only previews (such as `ContainerNotes`
 * rendering up to five note cards in a single pane).
 */
export function SuppressDocumentFind({ children }: PropsWithChildren) {
  return (
    <DocumentFindSuppressedContext.Provider value={true}>
      {children}
    </DocumentFindSuppressedContext.Provider>
  );
}

export function useDocumentFindSuppressed(): boolean {
  return useContext(DocumentFindSuppressedContext);
}

/**
 * A host pane's header slot for the open document's Find controls. `target` is
 * null until the slot element mounts. When `compact` is true (mobile phone
 * tier), the slot holds a single Find toggle button instead of a persistent
 * search box, and the full Find bar opens above the document only while active.
 */
export interface DocumentFindHeaderSlot {
  readonly compact: boolean;
  readonly target: HTMLElement | null;
}

const DocumentFindHeaderSlotContext =
  createContext<DocumentFindHeaderSlot | null>(null);

/**
 * Draws the document's Find in the host header: always present while Find is
 * available, in place of the toolbar toggle and (outside compact mobile mode)
 * the bar atop the document.
 */
export function DocumentFindHeaderSlotProvider({
  children,
  compact = false,
  target,
}: PropsWithChildren<{
  readonly compact?: boolean | undefined;
  readonly target: HTMLElement | null;
}>) {
  const slot = useMemo(() => ({ compact, target }), [compact, target]);
  return (
    <DocumentFindHeaderSlotContext.Provider value={slot}>
      {children}
    </DocumentFindHeaderSlotContext.Provider>
  );
}

/**
 * Keeps Find inside a viewer embedded in a document (such as a note's
 * attachment preview), whose host header belongs to the outer document.
 */
export function DocumentFindInBody({ children }: PropsWithChildren) {
  return (
    <DocumentFindHeaderSlotContext.Provider value={null}>
      {children}
    </DocumentFindHeaderSlotContext.Provider>
  );
}

export function useDocumentFindHeaderSlot(): DocumentFindHeaderSlot | null {
  return useContext(DocumentFindHeaderSlotContext);
}
