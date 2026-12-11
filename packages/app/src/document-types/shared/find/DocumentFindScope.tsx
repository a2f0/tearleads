import {
  createContext,
  type PropsWithChildren,
  useContext,
  useMemo,
} from "react";

const DocumentFindSuppressedContext = createContext(false);

/**
 * Suppresses in-document Find shortcuts and toolbar actions for embedded
 * read-only previews (such as `ContainerNotes` rendering up to five note cards
 * in a single pane).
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
 * A host pane's header slot for the open document's Find box. `target` is null
 * until the slot element mounts.
 */
export interface DocumentFindHeaderSlot {
  readonly target: HTMLElement | null;
}

const DocumentFindHeaderSlotContext =
  createContext<DocumentFindHeaderSlot | null>(null);

/**
 * Draws the document's Find in the host header: always present while Find is
 * available, in place of the toolbar toggle and the bar atop the document.
 */
export function DocumentFindHeaderSlotProvider({
  children,
  target,
}: PropsWithChildren<{ readonly target: HTMLElement | null }>) {
  const slot = useMemo(() => ({ target }), [target]);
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
