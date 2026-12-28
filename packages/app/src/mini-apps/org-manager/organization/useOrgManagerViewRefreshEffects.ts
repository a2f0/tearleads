import { useOrgManagerDataUsageRefreshEffect } from "../billing/useOrgManagerDataUsageRefreshEffect";
import { useOrgManagerGrantsRefreshEffect } from "../grants/useOrgManagerGrantsRefreshEffect";
import type {
  PolicyHistoryRefreshOptions,
  RefreshBehaviorOptions,
} from "../refresh";
import type { OrgManagerView } from "../routes";
import { useOrgManagerPolicyHistoryRefreshEffect } from "./useOrgManagerPolicyHistoryRefreshEffect";

interface OrgManagerViewRefreshEffectsInput {
  readonly enabled: boolean;
  readonly online: boolean;
  readonly paintLocalOrganizationPolicyHistory: () => Promise<void>;
  readonly readModelCursor: string | null;
  readonly scopeKey: string;
  readonly refreshDataUsage: () => Promise<void>;
  readonly refreshGrants: (options?: RefreshBehaviorOptions) => Promise<void>;
  readonly refreshOrganizationPolicyHistory: (
    options?: PolicyHistoryRefreshOptions,
  ) => Promise<void>;
  readonly view: OrgManagerView;
}

export function useOrgManagerViewRefreshEffects(
  input: OrgManagerViewRefreshEffectsInput,
): void {
  useOrgManagerDataUsageRefreshEffect({
    enabled: input.enabled,
    refreshDataUsage: input.refreshDataUsage,
    visible: input.view === "usage",
  });

  useOrgManagerGrantsRefreshEffect({
    enabled: input.enabled,
    readModelCursor: input.readModelCursor,
    refreshGrants: input.refreshGrants,
    scopeKey: input.scopeKey,
    visible: input.view === "grants",
  });

  useOrgManagerPolicyHistoryRefreshEffect({
    enabled: input.enabled,
    online: input.online,
    paintLocalOrganizationPolicyHistory:
      input.paintLocalOrganizationPolicyHistory,
    readModelCursor: input.readModelCursor,
    refreshOrganizationPolicyHistory: input.refreshOrganizationPolicyHistory,
    scopeKey: input.scopeKey,
    visible: input.view === "organization",
  });
}
