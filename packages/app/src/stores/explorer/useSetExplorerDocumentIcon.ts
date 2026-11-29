import type {
  ContainerDocumentLinks,
  ContainerDocumentQueries,
  DocumentSummary,
  DomainScope,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef } from "react";

export interface SetExplorerDocumentIconInput {
  readonly containerId: string | null;
  readonly documentId: string | null;
  readonly documentKind: StoredDocumentKind;
  readonly icon: string | null;
  readonly localId: string;
}

export type SetExplorerDocumentIcon = (
  input: SetExplorerDocumentIconInput,
) => Promise<DocumentSummary | null>;

export function useSetExplorerDocumentIcon(params: {
  readonly bumpDocumentListRevision: () => void;
  readonly dbReady: boolean;
  readonly documentLinks: ContainerDocumentLinks;
  readonly documentQueries: ContainerDocumentQueries;
  readonly domainScope: DomainScope;
  readonly mergeDocumentSummary: (nextDocument: DocumentSummary) => void;
}): SetExplorerDocumentIcon {
  const {
    bumpDocumentListRevision,
    dbReady,
    documentLinks,
    documentQueries,
    domainScope,
    mergeDocumentSummary,
  } = params;
  const domainScopeRef = useRef(domainScope);

  useEffect(() => {
    domainScopeRef.current = domainScope;
  }, [domainScope]);

  return useCallback(
    async (input: SetExplorerDocumentIconInput) => {
      if (!dbReady) {
        return null;
      }
      const writeScope = domainScope;
      const store = documentLinks.openDocument({
        containerId: input.containerId,
        createIfMissing: false,
        documentId: input.documentId,
        initialDocumentKind: input.documentKind,
        localId: input.localId,
        remoteSyncMode: "on-demand",
      });
      const saved = await store.setIcon(input.icon, {
        stillCurrent: () => domainScopeRef.current === writeScope,
      });
      if (!saved || domainScopeRef.current !== writeScope) {
        return null;
      }

      const nextSummary = await documentQueries.loadDocumentSummary(
        input.localId,
      );
      if (domainScopeRef.current !== writeScope) {
        return null;
      }
      if (nextSummary) {
        mergeDocumentSummary(nextSummary);
      }
      bumpDocumentListRevision();
      return nextSummary;
    },
    [
      bumpDocumentListRevision,
      dbReady,
      documentLinks,
      documentQueries,
      domainScope,
      mergeDocumentSummary,
    ],
  );
}
