import type { DomainScope } from "../../../data/shared/domainScope";

/** The staged listings a record released by taking its remote id. */
export interface ReleasedDocumentListings {
  /** The containers whose lanes hold a listing that is now due. */
  readonly containerIds: readonly string[];
  readonly documentId: string;
}

type Listener = (released: ReleasedDocumentListings) => void;

const listenersByScope = new WeakMap<DomainScope, Set<Listener>>();

/**
 * Tells the scope's hosts that staged listings became due, so a background
 * reconciler lists those lanes now instead of at its next scheduled pass.
 */
export function emitReleasedDocumentListings(
  domainScope: DomainScope,
  released: ReleasedDocumentListings,
): void {
  for (const listener of listenersByScope.get(domainScope) ?? []) {
    listener(released);
  }
}

export function subscribeToReleasedDocumentListings(
  domainScope: DomainScope,
  listener: Listener,
): () => void {
  const listeners = listenersByScope.get(domainScope) ?? new Set<Listener>();
  listeners.add(listener);
  listenersByScope.set(domainScope, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByScope.delete(domainScope);
  };
}
