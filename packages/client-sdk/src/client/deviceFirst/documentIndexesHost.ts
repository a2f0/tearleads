import type { DomainScope } from "../../data/shared/domainScope";
import { subscribeToPersistedDocuments } from "../../stores/documents/registry";
import type { ContainerContents } from "../containerContents";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import type { DocumentIndexesHost } from "./documentIndexes";

/**
 * Binds a scope's document indexes to its runtime: passes run only while the
 * runtime's database is ready and still belongs to this scope, and every
 * locally saved document of the scope, from an edit or a sync, requests one.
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
    runPass: (name, options) =>
      name === "search"
        ? containerContents.ensureDocumentSearchIndex(options)
        : containerContents.ensureDocumentCalendarIndex(options),
    subscribeToDocumentChanges: (listener) =>
      subscribeToPersistedDocuments(domainScope, () => listener()),
    subscribeToRuntime: input.subscribeToRuntime,
  };
}
