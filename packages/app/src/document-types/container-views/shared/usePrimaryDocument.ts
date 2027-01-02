import type {
  ContainerDocumentQueries,
  ContainerNode,
  DomainScope,
} from "@tearleads/client-sdk";
import { useCallback, useState } from "react";

/** Loads a container's primary document, or null when it has none. */
export function useLoadPrimaryDocument(
  node: ContainerNode,
  documentQueries: ContainerDocumentQueries,
  revision: number,
) {
  return useCallback(() => {
    void revision;
    return node.primaryDocumentId
      ? documentQueries.loadContainerDocumentSummary({
          containerId: node.id,
          documentId: node.primaryDocumentId,
        })
      : Promise.resolve(null);
  }, [node.id, node.primaryDocumentId, documentQueries, revision]);
}

/**
 * A key for what belongs to one container in one account scope: its requests,
 * drafts and saves are remounted when either of them changes.
 */
export function useContainerSessionKey(
  scope: DomainScope,
  containerId: string,
) {
  const [session, setSession] = useState({ containerId, key: 0, scope });
  if (session.scope !== scope || session.containerId !== containerId) {
    setSession({ containerId, key: session.key + 1, scope });
  }
  return session.key;
}
