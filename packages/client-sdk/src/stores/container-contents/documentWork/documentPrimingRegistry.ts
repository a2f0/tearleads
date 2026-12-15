import type { DomainScope } from "../../../data/shared/domainScope";

const documentPrimingByScope = new WeakMap<DomainScope, () => void>();

export function registerContainerContentsDocumentPriming(
  domainScope: DomainScope,
  requestDocumentPriming: () => void,
): void {
  documentPrimingByScope.set(domainScope, requestDocumentPriming);
}

/**
 * Re-arm priming after a local deletion so the next pass re-creates
 * still-listed documents. A new store already primes its documents on startup.
 */
export function requestContainerContentsDocumentPriming(
  domainScope: DomainScope,
): boolean {
  const requestDocumentPriming = documentPrimingByScope.get(domainScope);
  if (!requestDocumentPriming) {
    return false;
  }

  requestDocumentPriming();
  return true;
}
