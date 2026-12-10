import {
  createContext,
  type PropsWithChildren,
  useContext,
  useEffect,
  useState,
} from "react";

export interface DocumentFindInitialQueryRequest {
  readonly query: string;
  readonly requestId: number;
}

export interface DocumentFindInitialQueryContextValue {
  readonly consume: (requestId: number) => void;
  readonly request: DocumentFindInitialQueryRequest | null;
}

const DocumentFindInitialQueryContext =
  createContext<DocumentFindInitialQueryContextValue | null>(null);

/**
 * Turn a global or folder search query into a clean substring query for
 * in-document Find: collapse newlines, trim surrounding space, and unwrap a
 * single surrounding pair of quotes (for example `"quarterly roadmap"`).
 */
export function normalizeSearchQueryForDocumentFind(rawQuery: string): string {
  const collapsed = rawQuery.replaceAll(/[\r\n]+/gu, " ").trim();
  if (collapsed.length === 0) {
    return "";
  }
  const first = collapsed[0];
  const last = collapsed.at(-1);
  if (
    collapsed.length >= 2 &&
    (first === '"' || first === "'") &&
    last === first
  ) {
    const inner = collapsed.slice(1, -1);
    if (!inner.includes(first)) {
      return inner.trim();
    }
  }
  return collapsed;
}

/**
 * Supplies a one-shot initial Find query when a host (such as Global Search or
 * Explorer's inline folder search) opens a document directly to a search hit.
 */
export function DocumentFindInitialQueryProvider({
  children,
  value,
}: PropsWithChildren<{
  readonly value: DocumentFindInitialQueryContextValue | null;
}>) {
  return (
    <DocumentFindInitialQueryContext.Provider value={value}>
      {children}
    </DocumentFindInitialQueryContext.Provider>
  );
}

export function useDocumentFindInitialQuery(): DocumentFindInitialQueryContextValue | null {
  return useContext(DocumentFindInitialQueryContext);
}

/**
 * Consumes a one-shot initial Find query during render so the Find bar is open
 * on the first commit (before child editor auto-focus effects run), then
 * notifies the provider after commit.
 */
export function usePendingInitialFindQuery(findActive: boolean): string | null {
  const initialFind = useDocumentFindInitialQuery();
  const [appliedRequestId, setAppliedRequestId] = useState<number | null>(null);
  const pendingRequest =
    findActive &&
    initialFind?.request &&
    initialFind.request.query.length > 0 &&
    initialFind.request.requestId !== appliedRequestId
      ? initialFind.request
      : null;

  if (pendingRequest) {
    setAppliedRequestId(pendingRequest.requestId);
  }

  useEffect(() => {
    if (
      initialFind?.request &&
      initialFind.request.requestId === appliedRequestId
    ) {
      initialFind.consume(appliedRequestId);
    }
  }, [appliedRequestId, initialFind]);

  return pendingRequest?.query ?? null;
}
