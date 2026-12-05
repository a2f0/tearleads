import {
  resolveOrganizationBillingView,
  type SyncBillingGate,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTearleads } from "../sdk/TearleadsProvider";

type Resolution = "lapsed" | "syncable";

function useOutsideLapsedOrganizationIds(input: {
  readonly activeOrganizationId: string | null;
  readonly gate: SyncBillingGate;
  readonly identityKey: string | null;
}): ReadonlyArray<string> {
  const { organizations } = useTearleads();
  const { activeOrganizationId, gate, identityKey } = input;
  const [, setRevision] = useState(0);
  const [resolutions, setResolutions] = useState<
    ReadonlyMap<string, Resolution>
  >(() => new Map());
  const requestedRef = useRef<Set<string>>(new Set());
  const generationRef = useRef(0);

  useEffect(
    () => gate.subscribe(() => setRevision((value) => value + 1)),
    [gate],
  );

  useEffect(() => {
    generationRef.current += 1;
    requestedRef.current = new Set();
    setResolutions(new Map());
    return () => {
      generationRef.current += 1;
    };
  }, [identityKey]);

  const blockedIds =
    identityKey === null
      ? []
      : gate.listBlocksOutsideOrganization(activeOrganizationId);
  const blockedKey = blockedIds.join(",");

  useEffect(() => {
    const ids = blockedKey.length > 0 ? blockedKey.split(",") : [];
    const blockedSet = new Set(ids);
    for (const orgId of requestedRef.current) {
      if (!blockedSet.has(orgId)) requestedRef.current.delete(orgId);
    }
    setResolutions((current) => {
      const retained = new Map(
        Array.from(current).filter(([orgId]) => blockedSet.has(orgId)),
      );
      return retained.size === current.size ? current : retained;
    });

    const unread = ids.filter((orgId) => !requestedRef.current.has(orgId));
    for (const orgId of unread) requestedRef.current.add(orgId);
    const generation = generationRef.current;
    void (async () => {
      for (const orgId of unread) {
        const billing = await organizations
          .loadBillingForOrganization(orgId)
          .catch(() => null);
        if (generationRef.current !== generation) return;
        if (billing?.organizationId !== orgId) {
          requestedRef.current.delete(orgId);
          continue;
        }
        const next: Resolution = resolveOrganizationBillingView(
          billing,
          Date.now(),
        ).needsAttention
          ? "lapsed"
          : "syncable";
        setResolutions((current) =>
          current.get(orgId) === next
            ? current
            : new Map(current).set(orgId, next),
        );
      }
    })();
  }, [blockedKey, identityKey, organizations]);

  const outsideLapsedKey = blockedIds
    .filter((orgId) => resolutions.get(orgId) === "lapsed")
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
  const { syncBillingGate } = useTearleads();
  const outsideLapsedIds = useOutsideLapsedOrganizationIds({
    activeOrganizationId: input.activeOrganizationId,
    gate: syncBillingGate,
    identityKey: input.identityKey,
  });

  return useMemo(() => {
    const set = new Set<string>(outsideLapsedIds);
    if (input.activeBillingBlockedOrganizationId) {
      set.add(input.activeBillingBlockedOrganizationId);
    }
    return set;
  }, [input.activeBillingBlockedOrganizationId, outsideLapsedIds]);
}
