import {
  type OrganizationBilling,
  resolveOrganizationBillingView,
  type SyncBillingGate,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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

type OutsideBillingProbeMap = ReadonlyMap<string, OutsideBillingProbeState>;

const EMPTY_BLOCKED_ORGANIZATION_IDS: readonly string[] = [];

function resolveOutsideBillingProbeState(
  billing: OrganizationBilling,
  nowMs: number,
): OutsideBillingProbeState {
  return resolveOrganizationBillingView(billing, nowMs).needsAttention
    ? { status: "lapsed" }
    : { status: "syncable" };
}

function retainBlockedProbes(
  probes: OutsideBillingProbeMap,
  blockedOrganizationIds: readonly string[],
): OutsideBillingProbeMap {
  const blocked = new Set(blockedOrganizationIds);
  const retained = new Map(
    Array.from(probes).filter(([orgId]) => blocked.has(orgId)),
  );
  return retained.size === probes.size ? probes : retained;
}

async function probeUnreadOrganizations(params: {
  readonly generation: number;
  readonly generationRef: { current: number };
  readonly loadBilling: (
    organizationId: string,
  ) => Promise<OrganizationBilling | null>;
  readonly probesRef: { current: Map<string, OutsideBillingProbeState> };
  readonly setProbes: Dispatch<SetStateAction<OutsideBillingProbeMap>>;
  readonly unread: readonly string[];
}): Promise<void> {
  const { generation, generationRef, loadBilling, probesRef, setProbes } =
    params;
  for (const orgId of params.unread) {
    const billing = await loadBilling(orgId).catch(() => null);
    if (generationRef.current !== generation) return;
    if (!probesRef.current.has(orgId)) continue;
    if (billing?.organizationId !== orgId) {
      probesRef.current.delete(orgId);
      setProbes((current) => {
        if (!current.has(orgId)) return current;
        const next = new Map(current);
        next.delete(orgId);
        return next;
      });
      continue;
    }
    const nextState = resolveOutsideBillingProbeState(billing, Date.now());
    probesRef.current.set(orgId, nextState);
    setProbes((current) =>
      current.get(orgId)?.status === nextState.status
        ? current
        : new Map(current).set(orgId, nextState),
    );
  }
}

/**
 * Resolves which non-active 402-blocked organizations actually have lapsed
 * billing (excluding free `local` organizations).
 *
 * Scoped to one authenticated session via `identityKey` so a logout or
 * identity switch drops prior verdicts and in-flight reads (including an
 * A -> B -> A switch back to the same identity).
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
  const [, setBlockRevision] = useState(0);
  const [probes, setProbes] = useState<OutsideBillingProbeMap>(() => new Map());
  // Mirror of probes for synchronous dedup across effect re-runs and StrictMode
  // without re-reading already-requested organizations when another org blocks.
  const probesRef = useRef<Map<string, OutsideBillingProbeState>>(new Map());
  const sessionGenerationRef = useRef(0);

  useEffect(
    () => gate.subscribe(() => setBlockRevision((revision) => revision + 1)),
    [gate],
  );

  // Drop every verdict when the session changes; declared before the resolving
  // effect so the clear lands first when both run.
  useEffect(() => {
    sessionGenerationRef.current += 1;
    probesRef.current = new Map();
    setProbes(new Map());
    return () => {
      sessionGenerationRef.current += 1;
    };
  }, [identityKey]);

  const blockedIds =
    identityKey === null
      ? EMPTY_BLOCKED_ORGANIZATION_IDS
      : gate.listBlocksOutsideOrganization(activeOrganizationId);
  const blockedKey = blockedIds.join(",");

  useEffect(() => {
    const ids = blockedKey.length > 0 ? blockedKey.split(",") : [];
    const blockedSet = new Set(ids);
    for (const orgId of probesRef.current.keys()) {
      if (!blockedSet.has(orgId)) probesRef.current.delete(orgId);
    }
    setProbes((current) => retainBlockedProbes(current, ids));

    const unread = ids.filter((orgId) => !probesRef.current.has(orgId));
    for (const orgId of unread) {
      probesRef.current.set(orgId, { status: "loading" });
    }
    if (unread.length > 0) {
      setProbes(new Map(probesRef.current));
      void probeUnreadOrganizations({
        generation: sessionGenerationRef.current,
        generationRef: sessionGenerationRef,
        loadBilling,
        probesRef,
        setProbes,
        unread,
      });
    }
  }, [blockedKey, identityKey, loadBilling]);

  const outsideLapsedKey = blockedIds
    .filter((orgId) => probes.get(orgId)?.status === "lapsed")
    .join("\u0000");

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
  const loadBilling = useCallback(
    (organizationId: string) =>
      organizations.loadBillingForOrganization(organizationId),
    [organizations],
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
