import { createContext, type PropsWithChildren, useContext } from "react";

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
