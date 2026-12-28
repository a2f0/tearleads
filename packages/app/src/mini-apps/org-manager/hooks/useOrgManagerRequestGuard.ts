import { useLayoutEffect, useMemo, useRef } from "react";
import type { OrgManagerRequestGuard, OrgManagerRequestKind } from "../refresh";

export type { OrgManagerRequestGuard, OrgManagerRequestKind } from "../refresh";

interface RequestScopeState {
  active: boolean;
  readonly managedLoadingKinds: Set<OrgManagerRequestKind>;
  readonly requestIds: Map<OrgManagerRequestKind, number>;
  readonly scopeKey: string;
}

function createRequestScopeState(scopeKey: string): RequestScopeState {
  return {
    active: true,
    managedLoadingKinds: new Set(),
    requestIds: new Map(),
    scopeKey,
  };
}

export function createOrgManagerRequestGuard(
  scopeStateRef: { current: RequestScopeState } = {
    current: createRequestScopeState("default"),
  },
): OrgManagerRequestGuard {
  const begin = (kind: OrgManagerRequestKind): (() => boolean) => {
    const scopeState = scopeStateRef.current;
    // A refreshed selection or mutation supersedes its older-page reads.
    // Loading a page must leave an in-flight member/detail refresh active.
    if (kind === "groupDetails") {
      scopeState.requestIds.set(
        "groupHistoryPage",
        (scopeState.requestIds.get("groupHistoryPage") ?? 0) + 1,
      );
    }
    if (kind === "organizationPolicyHistory") {
      scopeState.requestIds.set(
        "organizationHistoryPage",
        (scopeState.requestIds.get("organizationHistoryPage") ?? 0) + 1,
      );
    }
    const effectiveKind =
      kind === "organizationPolicyHistoryLive"
        ? "organizationPolicyHistory"
        : kind;
    const requestId = (scopeState.requestIds.get(effectiveKind) ?? 0) + 1;
    scopeState.requestIds.set(effectiveKind, requestId);

    return () =>
      scopeState.active &&
      scopeStateRef.current === scopeState &&
      scopeState.requestIds.get(effectiveKind) === requestId;
  };

  return Object.assign(begin, {
    consumeManagedLoading: (kind: OrgManagerRequestKind): boolean =>
      scopeStateRef.current.active &&
      scopeStateRef.current.managedLoadingKinds.delete(kind),
    markManagedLoading: (kind: OrgManagerRequestKind): void => {
      if (scopeStateRef.current.active) {
        scopeStateRef.current.managedLoadingKinds.add(kind);
      }
    },
  });
}

/**
 * Produces latest-request guards scoped to the active authenticated
 * organization. A committed scope change invalidates every outstanding
 * request and clears its managed loading marks before effects or user
 * interactions can start work in the new org.
 */
export function useOrgManagerRequestGuard(
  scopeKey: string,
): OrgManagerRequestGuard {
  const scopeStateRef = useRef<RequestScopeState>(
    createRequestScopeState(scopeKey),
  );

  useLayoutEffect(() => {
    scopeStateRef.current.active = false;
    const scopeState = createRequestScopeState(scopeKey);
    scopeStateRef.current = scopeState;
    return () => {
      scopeState.active = false;
    };
  }, [scopeKey]);

  return useMemo(() => createOrgManagerRequestGuard(scopeStateRef), []);
}
