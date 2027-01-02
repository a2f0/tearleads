import type { DomainScope } from "@tearleads/client-sdk";

/**
 * Gives each domain scope its own value, made when it is first asked for and
 * kept for as long as the scope.
 */
export function perDomainScope<Value extends object>(
  create: () => Value,
): (domainScope: DomainScope) => Value {
  const values = new WeakMap<DomainScope, Value>();
  return (domainScope) => {
    const existing = values.get(domainScope);
    if (existing) return existing;
    const created = create();
    values.set(domainScope, created);
    return created;
  };
}
