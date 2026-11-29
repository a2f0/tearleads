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

export type SetExplorerDocumentIconResult =
  | { readonly saved: false }
  | {
      readonly icon: string | null;
      readonly saved: true;
      readonly summary: DocumentSummary | null;
    };

export type SetExplorerDocumentIcon = (
  input: SetExplorerDocumentIconInput,
) => Promise<SetExplorerDocumentIconResult>;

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
    async (
      input: SetExplorerDocumentIconInput,
    ): Promise<SetExplorerDocumentIconResult> => {
      if (!dbReady) {
        return { saved: false };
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
        return { saved: false };
      }

      // The icon write has already committed durably; treat the summary refresh
      // as best effort so a transient read failure never masks a saved icon.
      let nextSummary: DocumentSummary | null = null;
      try {
        nextSummary = await documentQueries.loadDocumentSummary(input.localId);
      } catch {
        nextSummary = null;
      }
      if (domainScopeRef.current !== writeScope) {
        return { saved: false };
      }
      if (nextSummary) {
        mergeDocumentSummary(nextSummary);
      }
      bumpDocumentListRevision();
      return {
        icon: nextSummary ? (nextSummary.icon ?? null) : input.icon,
        saved: true,
        summary: nextSummary,
      };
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
