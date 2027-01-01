import type {
  DomainScope,
  OrganizationMembership,
} from "@tearleads/client-sdk";
import { sameItems } from "../../utils/equality";

interface ScopeMembershipStore {
  readonly listeners: Set<() => void>;
  organizationIds: ReadonlyArray<string> | null;
}

const storesByScope = new WeakMap<DomainScope, ScopeMembershipStore>();

function getOrCreateScopeMembershipStore(
  domainScope: DomainScope,
): ScopeMembershipStore {
  let store = storesByScope.get(domainScope);
  if (!store) {
    store = {
      listeners: new Set(),
      organizationIds: null,
    };
    storesByScope.set(domainScope, store);
  }
  return store;
}

/**
 * Records the server-authoritative membership organization ids for a domain
 * scope so Explorer, Sync Status tray, and System Monitor classify detached
 * organizations identically without issuing extra membership requests.
 */
export function recordScopeOrganizationMemberships(
  domainScope: DomainScope,
  memberships: readonly OrganizationMembership[],
): void {
  const store = getOrCreateScopeMembershipStore(domainScope);
  const nextIds = Array.from(
    new Set(
      memberships
        .map((membership) => membership.organizationId)
        .filter((id) => id.length > 0),
    ),
  ).sort();
  if (sameItems(store.organizationIds, nextIds)) return;
  store.organizationIds = nextIds;
  for (const listener of [...store.listeners]) listener();
}

export function getScopeOrganizationMembershipIds(
  domainScope: DomainScope,
): ReadonlyArray<string> | null {
  return storesByScope.get(domainScope)?.organizationIds ?? null;
}

export function subscribeScopeOrganizationMemberships(
  domainScope: DomainScope,
  listener: () => void,
): () => void {
  const store = getOrCreateScopeMembershipStore(domainScope);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}
