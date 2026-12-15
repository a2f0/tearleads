import {
  type OrganizationBilling,
  resolveOrganizationBillingView,
  type SyncBillingGate,
} from "@tearleads/client-sdk";
import { loadEngineBilling } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useTearleads } from "../sdk/TearleadsProvider";

/**
 * Explicit per-organization billing probe state for a 402-blocked non-active
 * organization. `lapsed` is the only state that warrants attention: it mirrors
 * `OrganizationBillingView.needsAttention`, excluding the free `local` tier
 * (which the server also 402s even though it was never syncing).
 */
type OutsideBillingProbeState =
  | { readonly status: "loading" }
  | { readonly status: "lapsed" }
  | { readonly status: "syncable" };

interface GateBillingProbeStore {
  generation: number;
  identityKey: string | null | undefined;
  readonly listeners: Set<() => void>;
  probes: Map<string, OutsideBillingProbeState>;
}

const storesByGate = new WeakMap<SyncBillingGate, GateBillingProbeStore>();
const EMPTY_BLOCKED_ORGANIZATION_IDS: readonly string[] = [];

function getOrCreateGateBillingProbeStore(
  gate: SyncBillingGate,
): GateBillingProbeStore {
  let store = storesByGate.get(gate);
  if (!store) {
    store = {
      generation: 0,
      identityKey: undefined,
      listeners: new Set(),
      probes: new Map(),
    };
    storesByGate.set(gate, store);
  }
  return store;
}

function notifyProbeStore(store: GateBillingProbeStore): void {
  for (const listener of [...store.listeners]) listener();
}

function resolveOutsideBillingProbeState(
  billing: OrganizationBilling,
  nowMs: number,
): OutsideBillingProbeState {
  return resolveOrganizationBillingView(billing, nowMs).needsAttention
    ? { status: "lapsed" }
    : { status: "syncable" };
}

function syncProbeStoreIdentity(
  store: GateBillingProbeStore,
  identityKey: string | null,
): void {
  if (store.identityKey === identityKey) return;
  store.identityKey = identityKey;
  store.generation += 1;
  store.probes = new Map();
  notifyProbeStore(store);
}

function pruneRecoveredProbes(
  store: GateBillingProbeStore,
  gate: SyncBillingGate,
): void {
  const stillBlocked = new Set(gate.listBlocksOutsideOrganization(null));
  let pruned = false;
  for (const orgId of store.probes.keys()) {
    if (!stillBlocked.has(orgId)) {
      store.probes.delete(orgId);
      pruned = true;
    }
  }
  if (pruned) notifyProbeStore(store);
}

async function probeUnreadOrganizations(params: {
  readonly generation: number;
  readonly loadBilling: (
    organizationId: string,
  ) => Promise<OrganizationBilling | null>;
  readonly store: GateBillingProbeStore;
  readonly unread: readonly string[];
}): Promise<void> {
  const { generation, loadBilling, store } = params;
  for (const orgId of params.unread) {
    const billing = await loadBilling(orgId).catch(() => null);
    if (store.generation !== generation) return;
    if (!store.probes.has(orgId)) continue;
    if (billing?.organizationId !== orgId) {
      store.probes.delete(orgId);
      notifyProbeStore(store);
      continue;
    }
    const nextState = resolveOutsideBillingProbeState(billing, Date.now());
    if (store.probes.get(orgId)?.status !== nextState.status) {
      store.probes.set(orgId, nextState);
      notifyProbeStore(store);
    }
  }
}

/**
 * Resolves which non-active 402-blocked organizations actually have lapsed
 * billing (excluding free `local` organizations).
 *
 * State is shared per `SyncBillingGate` so Explorer and the Sync Status tray
 * reuse a single billing fetch per blocked organization. Scoped to one
 * authenticated session via `identityKey` so logout or an A -> B -> A session
 * switch drops prior verdicts and in-flight reads.
 */
export function useOutsideLapsedOrganizationIds(input: {
  readonly activeOrganizationId: string | null;
  readonly gate: SyncBillingGate;
  readonly identityKey: string | null;
  readonly loadBilling: (
    organizationId: string,
  ) => Promise<OrganizationBilling | null>;
}): ReadonlyArray<string> {
  const { activeOrganizationId, gate, identityKey, loadBilling } = input;
  const [, setVersion] = useState(0);
  const store = getOrCreateGateBillingProbeStore(gate);

  useEffect(() => {
    const bump = () => setVersion((value) => value + 1);
    store.listeners.add(bump);
    const unsubGate = gate.subscribe(bump);
    return () => {
      store.listeners.delete(bump);
      unsubGate();
    };
  }, [gate, store]);

  useEffect(() => {
    syncProbeStoreIdentity(store, identityKey);
  }, [identityKey, store]);

  const blockedIds =
    identityKey === null
      ? EMPTY_BLOCKED_ORGANIZATION_IDS
      : gate.listBlocksOutsideOrganization(activeOrganizationId);
  const blockedKey = blockedIds.join(",");

  useEffect(() => {
    syncProbeStoreIdentity(store, identityKey);
    pruneRecoveredProbes(store, gate);
    if (identityKey === null) return;

    const ids = blockedKey.length > 0 ? blockedKey.split(",") : [];
    const unread = ids.filter((orgId) => !store.probes.has(orgId));
    if (unread.length === 0) return;

    for (const orgId of unread) {
      store.probes.set(orgId, { status: "loading" });
    }
    void probeUnreadOrganizations({
      generation: store.generation,
      loadBilling,
      store,
      unread,
    });
  }, [blockedKey, gate, identityKey, loadBilling, store]);

  const outsideLapsedKey =
    store.identityKey === identityKey
      ? blockedIds
          .filter((orgId) => store.probes.get(orgId)?.status === "lapsed")
          .join("\u0000")
      : "";

  return useMemo(
    () => (outsideLapsedKey.length > 0 ? outsideLapsedKey.split("\u0000") : []),
    [outsideLapsedKey],
  );
}

/**
 * Returns the set of organization ids currently blocked on billing: the active
 * organization (when its billing view cannot sync) plus any non-active
 * organization whose 402 block resolved as lapsed.
 */
export function useBillingBlockedOrganizationIds(input: {
  readonly activeOrganizationId: string | null;
  readonly activeBillingBlockedOrganizationId: string | null;
  readonly identityKey: string | null;
}): ReadonlySet<string> {
  const { organizations, syncBillingGate } = useTearleads();
  const engineClient = useIdentityEngineClient();
  const loadBilling = useCallback(
    (organizationId: string) =>
      engineClient
        ? loadEngineBilling(engineClient, organizationId)
        : organizations.loadBillingForOrganization(organizationId),
    [engineClient, organizations],
  );
  const outsideLapsedIds = useOutsideLapsedOrganizationIds({
    activeOrganizationId: input.activeOrganizationId,
    gate: syncBillingGate,
    identityKey: input.identityKey,
    loadBilling,
  });

  return useMemo(() => {
    const set = new Set<string>(outsideLapsedIds);
    if (input.activeBillingBlockedOrganizationId) {
      set.add(input.activeBillingBlockedOrganizationId);
    }
    return set;
  }, [input.activeBillingBlockedOrganizationId, outsideLapsedIds]);
}
