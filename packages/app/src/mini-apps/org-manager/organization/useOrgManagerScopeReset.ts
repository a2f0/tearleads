import { useEffect, useRef } from "react";

interface OrgManagerScopeResetInput {
  readonly closeContextMenu: () => void;
  readonly closeOrganizationDetails: () => void;
  readonly organizationId: string | null;
  readonly resetDirectoryState: () => void;
  readonly scopeKey: string;
  readonly setError: (value: null) => void;
  readonly setGrants: (value: null) => void;
  readonly setLoading: (value: false) => void;
  readonly setLoadingUserDetail: (value: false) => void;
  readonly setMutating: (value: false) => void;
  readonly setOrganizationPolicyHistory: (value: null) => void;
}

/**
 * Clears view state only when the selected organization scope changes. What the
 * route has open closes only when its organization is left: the scope also
 * changes while the app starts, before a link's group or version has loaded.
 */
export function useOrgManagerScopeReset(
  input: OrgManagerScopeResetInput,
): void {
  const previousScopeKeyRef = useRef(input.scopeKey);
  const previousOrganizationIdRef = useRef(input.organizationId);
  useEffect(() => {
    if (previousScopeKeyRef.current === input.scopeKey) {
      return;
    }
    previousScopeKeyRef.current = input.scopeKey;
    const previousOrganizationId = previousOrganizationIdRef.current;
    previousOrganizationIdRef.current = input.organizationId;
    input.resetDirectoryState();
    if (
      previousOrganizationId !== null &&
      previousOrganizationId !== input.organizationId
    ) {
      input.closeOrganizationDetails();
    }
    input.setOrganizationPolicyHistory(null);
    input.setGrants(null);
    input.setError(null);
    // An in-flight managed refresh abandoned by the scope guard skips its own
    // finally-clear, so the reset must release the busy flags itself.
    input.setLoading(false);
    input.setLoadingUserDetail(false);
    input.setMutating(false);
    input.closeContextMenu();
  }, [input]);
}
