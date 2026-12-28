import type { EngineClient } from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type { PolicyHistoryRefreshOptions } from "../refresh";

interface OrgManagerPolicyHistoryRefreshInput {
  readonly enabled: boolean;
  readonly engineClient?: Pick<EngineClient, "onPolicyHistoryUpdated"> | null;
  readonly online: boolean;
  readonly paintLocalOrganizationPolicyHistory: () => Promise<void>;
  readonly readModelCursor: string | null;
  readonly refreshOrganizationPolicyHistory: (
    options?: PolicyHistoryRefreshOptions,
  ) => Promise<void>;
  readonly scopeKey: string;
  readonly visible: boolean;
}

/**
 * Drives the Organization → Policy history tab:
 * - Paints local verified snapshots immediately on entry or scope switch and
 *   catches up against the server when online.
 * - Quietly catches up via O(1) delta whenever `readModelCursor` advances or
 *   connectivity returns while the tab is open.
 * - Subscribes to `engineClient.onPolicyHistoryUpdated` so foreground parallel
 *   group hydration and background warming paint live without clicking Refresh.
 */
export function useOrgManagerPolicyHistoryRefreshEffect(
  input: OrgManagerPolicyHistoryRefreshInput,
): void {
  const defaultEngineClient = useIdentityEngineClient();
  const engineClient =
    input.engineClient !== undefined ? input.engineClient : defaultEngineClient;
  const active = input.enabled && input.visible;
  const previousRef = useRef({
    active: false,
    cursor: input.readModelCursor,
    online: input.online,
    scopeKey: input.scopeKey,
  });
  const paintLocalRef = useRef(input.paintLocalOrganizationPolicyHistory);
  paintLocalRef.current = input.paintLocalOrganizationPolicyHistory;

  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = {
      active,
      cursor: input.readModelCursor,
      online: input.online,
      scopeKey: input.scopeKey,
    };
    if (!active) {
      return;
    }
    if (!previous.active || previous.scopeKey !== input.scopeKey) {
      void input.refreshOrganizationPolicyHistory({
        clearError: true,
        manageLoading: false,
      });
      return;
    }
    if (
      previous.cursor !== input.readModelCursor ||
      (!previous.online && input.online)
    ) {
      void input.refreshOrganizationPolicyHistory({
        clearError: false,
        manageLoading: false,
        preservePagination: true,
      });
    }
  }, [
    active,
    input.online,
    input.readModelCursor,
    input.refreshOrganizationPolicyHistory,
    input.scopeKey,
  ]);

  useEffect(() => {
    if (!active || !engineClient?.onPolicyHistoryUpdated) {
      return;
    }
    return engineClient.onPolicyHistoryUpdated(() => {
      void paintLocalRef.current();
    });
  }, [active, engineClient]);
}
