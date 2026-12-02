import type { DomainScope } from "../../data/shared/domainScope";
import {
  subscribeToPersistedDocumentDeletions,
  subscribeToPersistedDocuments,
} from "../../stores/documents/registry";
import type { ContainerContents } from "../containerContents";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import type { DocumentIndexesHost } from "./documentIndexes";

/**
 * Binds a scope's document indexes to its runtime: passes run only while the
 * runtime's database is ready and still belongs to this scope, and every
 * locally saved or deleted document of the scope, from an edit or a sync,
 * requests one.
 */
export function createDocumentIndexesHost(input: {
  readonly containerContents: ContainerContents;
  readonly domainScope: DomainScope;
  readonly runtimeService: InternalRuntime;
  readonly subscribeToRuntime: (listener: () => void) => () => void;
}): DocumentIndexesHost {
  const { containerContents, domainScope, runtimeService } = input;
  return {
    canIndex: () => {
      const { infra, state } = runtimeService.workflowInput();
      return state.domainScope === domainScope && infra.dbStatus === "ready";
    },
    logError: (message, error) =>
      runtimeService.workflowInput().util.logError(message, error),
    // A pass must see every save that requested it, so it never joins a
    // backfill run another caller began earlier. `beginPass` calls this in the
    // same microtask as `canIndex`, so the pass uses the database just checked.
    runPass: (name, options) => {
      const fresh = { ...options, fresh: true };
      return name === "search"
        ? containerContents.ensureDocumentSearchIndex(fresh)
        : containerContents.ensureDocumentCalendarIndex(fresh);
    },
    subscribeToDocumentChanges: (listener) => {
      const stopSaves = subscribeToPersistedDocuments(domainScope, () =>
        listener(),
      );
      const stopDeletions = subscribeToPersistedDocumentDeletions(
        domainScope,
        () => listener(),
      );
      return () => {
        stopSaves();
        stopDeletions();
      };
    },
    subscribeToRuntime: input.subscribeToRuntime,
  };
}
