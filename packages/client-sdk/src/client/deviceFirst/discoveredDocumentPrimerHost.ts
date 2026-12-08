import type { DomainScope } from "../../data/shared/domainScope";
import { getOrCreateOrganizationSyncPauses } from "../../data/sync/organizationSyncPauses";
import type { LocalProjectionStore } from "../../stores/local-projection";
import {
  type ContainerContents,
  createContainerContentsStoreRuntime as createDeviceFirstWorkflowRuntime,
} from "../containerContents";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import type { DiscoveredDocumentPrimerHost } from "./discoveredDocumentPrimer";

/**
 * Binds the discovered-document primer to one scope: it primes only while
 * this scope's runtime can sync, and honors the scope's organization pauses.
 */
export function createDiscoveredDocumentPrimerHost(input: {
  readonly containerContents: ContainerContents;
  readonly domainScope: DomainScope;
  readonly runtimeService: InternalRuntime;
  readonly store: LocalProjectionStore;
}): DiscoveredDocumentPrimerHost {
  const { containerContents, domainScope, runtimeService, store } = input;
  const syncPauses = getOrCreateOrganizationSyncPauses(domainScope);
  return {
    projection: store,
    canPrime: () => {
      const runtime = runtimeService.workflowInput();
      return (
        runtime.state.domainScope === domainScope &&
        runtime.infra.dbStatus === "ready" &&
        runtime.auth.isAuthenticated &&
        runtime.state.online
      );
    },
    loadSyncPauses: () =>
      syncPauses.load(runtimeService.workflowInput().infra.execSql),
    isContainerPaused: (container) => syncPauses.isContainerPaused(container),
    subscribeToSyncPauses: (listener) => syncPauses.subscribe(listener),
    openDocuments: (targets) => {
      const documentLinks = containerContents.documentLinks();
      for (const target of targets) {
        try {
          documentLinks.openDocument(target);
        } catch (error) {
          // One store that cannot open must not keep the rest from syncing.
          const { log, logError } =
            createDeviceFirstWorkflowRuntime(runtimeService).util;
          const message =
            "Failed to open a discovered document for background sync";
          if (logError) logError(message, error);
          else log(message);
        }
      }
    },
  };
}
