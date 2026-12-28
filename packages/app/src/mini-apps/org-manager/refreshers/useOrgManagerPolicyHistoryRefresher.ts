import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import { type Dispatch, type SetStateAction, useCallback } from "react";
import type { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import type { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import { mergeOrganizationPolicyHistoryPage } from "../policy-history/organizationPolicyHistoryPages";
import {
  beginManagedLoading,
  clearErrorIfRequested,
  getRefreshBehavior,
  type RefreshBehaviorOptions,
  setUnknownError,
} from "../refresh";

type PolicyHistoryActions = Pick<
  ReturnType<typeof useOrgManagerActions>,
  "loadLocalPolicyHistory" | "loadPolicyHistory"
>;

interface OrgManagerPolicyHistoryRefresherInput {
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly markOrganizationPolicyHistorySettled: () => void;
  readonly orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
  readonly setOrganizationPolicyHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
}

interface PolicyHistoryLoadContext {
  readonly actions: PolicyHistoryActions;
  readonly isCurrentRequest: () => boolean;
  readonly markSettled: () => void;
  readonly online: boolean;
  readonly setHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
  readonly supersedeLocalPaints: () => void;
}

const FAIL_CLOSED_POLICY_ERROR_CODES = new Set([
  "account_deleted",
  "account_suspended",
  "device_removed",
  "false_group_policy",
]);

function readObjectField(error: unknown, key: string): unknown {
  return typeof error === "object" && error !== null && key in error
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Cryptographic, keying, protocol, and account-removal refusals fail closed
 * and must clear the displayed policy history rather than keeping stale rows.
 * Operational/transient failures (timeouts, cancelled workflows, failed session
 * setup, HTTP 5xx) retain the already-verified local snapshot while surfacing
 * the error banner.
 */
function isPolicyHistoryRefusal(error: unknown): boolean {
  const errorCode = readObjectField(error, "errorCode");
  if (
    typeof errorCode === "string" &&
    FAIL_CLOSED_POLICY_ERROR_CODES.has(errorCode)
  ) {
    return true;
  }
  const name = readObjectField(error, "name");
  const status = readObjectField(error, "status");
  return (
    name === "EngineRemoteWorkflowError" &&
    errorCode === null &&
    status === null
  );
}

function applyMergedPolicyHistory(
  setHistory: Dispatch<SetStateAction<OrganizationPolicyHistory | null>>,
  page: OrganizationPolicyHistory,
  source: "local" | "remote",
): void {
  setHistory((previous) =>
    mergeOrganizationPolicyHistoryPage(previous, page, source),
  );
}

/**
 * A null remote reconcile is either a transient decline (offline or session
 * not ready) or an authoritative denial that purged SQLite. Re-reading SQLite
 * distinguishes them: retained rows stay painted; absence clears the view.
 */
async function resolveRetainedPolicyHistory(
  ctx: PolicyHistoryLoadContext,
): Promise<void> {
  const retained = await ctx.actions.loadLocalPolicyHistory();
  if (!ctx.isCurrentRequest()) {
    return;
  }
  if (retained === null) {
    ctx.setHistory(null);
    return;
  }
  applyMergedPolicyHistory(ctx.setHistory, retained, "local");
}

async function reconcileRemotePolicyHistory(
  ctx: PolicyHistoryLoadContext,
  localLoaded: boolean,
): Promise<void> {
  try {
    const remotePage = await ctx.actions.loadPolicyHistory();
    if (!ctx.isCurrentRequest()) {
      return;
    }
    if (remotePage !== null) {
      // Drop any earlier in-flight local paint triggered mid-read so a stale
      // `isComplete: false` snapshot cannot overwrite the settled remote page.
      ctx.supersedeLocalPaints();
      applyMergedPolicyHistory(ctx.setHistory, remotePage, "remote");
      return;
    }
    await resolveRetainedPolicyHistory(ctx);
  } catch (remoteError) {
    if (!ctx.isCurrentRequest()) {
      return;
    }
    if (!localLoaded || isPolicyHistoryRefusal(remoteError)) {
      ctx.setHistory(null);
    } else {
      await resolveRetainedPolicyHistory(ctx).catch(() => {
        if (ctx.isCurrentRequest()) {
          ctx.setHistory(null);
        }
      });
    }
    throw remoteError;
  }
}

async function runLocalFirstPolicyHistoryLoad(
  ctx: PolicyHistoryLoadContext,
): Promise<void> {
  let localPage: OrganizationPolicyHistory | null;
  try {
    localPage = await ctx.actions.loadLocalPolicyHistory();
  } catch (localError) {
    if (ctx.isCurrentRequest()) {
      ctx.setHistory(null);
    }
    throw localError;
  }
  if (!ctx.isCurrentRequest()) {
    return;
  }
  const localLoaded = localPage !== null;
  if (localPage !== null) {
    applyMergedPolicyHistory(ctx.setHistory, localPage, "local");
    ctx.markSettled();
  }
  if (!ctx.online) {
    if (localPage === null) {
      ctx.setHistory(null);
    }
    return;
  }
  await reconcileRemotePolicyHistory(ctx, localLoaded);
}

/**
 * Scope-bound local snapshot painter that never cancels the active foreground
 * `organizationPolicyHistory` catch-up, while automatically dropping stale
 * in-flight local reads on any scope change (organization, user, database,
 * signing key) or unmount via `beginRequest("organizationPolicyHistoryLocal")`.
 */
function useLocalPolicyHistoryPainter(input: {
  readonly actions: PolicyHistoryActions;
  readonly beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly markSettled: () => void;
  readonly organizationId: string | null;
  readonly setHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
}) {
  const {
    actions,
    beginRequest,
    canLoadAuthenticatedOrgData,
    markSettled,
    organizationId,
    setHistory,
  } = input;

  return useCallback(async () => {
    const isCurrentLocalPaint = beginRequest("organizationPolicyHistoryLocal");
    if (
      !isCurrentLocalPaint() ||
      !canLoadAuthenticatedOrgData ||
      !organizationId
    ) {
      return;
    }
    try {
      const localPage = await actions.loadLocalPolicyHistory();
      if (
        !isCurrentLocalPaint() ||
        localPage === null ||
        localPage.organizationId !== organizationId
      ) {
        return;
      }
      applyMergedPolicyHistory(setHistory, localPage, "local");
      markSettled();
    } catch {
      // Progressive local repaints are best-effort; foreground catch-up
      // surfaces any verification or storage failure explicitly.
    }
  }, [
    actions,
    beginRequest,
    canLoadAuthenticatedOrgData,
    markSettled,
    organizationId,
    setHistory,
  ]);
}

/**
 * Local-first organization policy history refresher and non-cancelling local
 * snapshot painter.
 */
export function useOrgManagerPolicyHistoryRefresher(
  input: OrgManagerPolicyHistoryRefresherInput,
) {
  const {
    appData,
    beginRequest,
    canLoadAuthenticatedOrgData,
    markOrganizationPolicyHistorySettled,
    orgManagerActions,
    setError,
    setLoading,
    setOrganizationPolicyHistory,
  } = input;
  const organizationId = appData.auth.organizationId;
  const online = appData.state?.online ?? true;

  const paintLocalOrganizationPolicyHistory = useLocalPolicyHistoryPainter({
    actions: orgManagerActions,
    beginRequest,
    canLoadAuthenticatedOrgData,
    markSettled: markOrganizationPolicyHistorySettled,
    organizationId,
    setHistory: setOrganizationPolicyHistory,
  });

  const refreshOrganizationPolicyHistory = useCallback(
    async (options: RefreshBehaviorOptions = {}): Promise<void> => {
      const isCurrentRequest = beginRequest("organizationPolicyHistory");
      if (!isCurrentRequest()) {
        return;
      }
      if (!canLoadAuthenticatedOrgData) {
        beginManagedLoading(
          beginRequest,
          setLoading,
          "organizationPolicyHistory",
          false,
        )();
        setOrganizationPolicyHistory(null);
        return;
      }

      const { shouldClearError, shouldManageLoading } =
        getRefreshBehavior(options);
      const releaseLoading = beginManagedLoading(
        beginRequest,
        setLoading,
        "organizationPolicyHistory",
        shouldManageLoading,
      );
      clearErrorIfRequested(shouldClearError, setError);

      try {
        await runLocalFirstPolicyHistoryLoad({
          actions: orgManagerActions,
          isCurrentRequest,
          markSettled: markOrganizationPolicyHistorySettled,
          online,
          setHistory: setOrganizationPolicyHistory,
          supersedeLocalPaints: () => {
            beginRequest("organizationPolicyHistoryLocal");
          },
        });
      } catch (nextError) {
        if (isCurrentRequest()) {
          setUnknownError(setError, nextError);
        }
      } finally {
        if (isCurrentRequest()) {
          releaseLoading();
          markOrganizationPolicyHistorySettled();
        }
      }
    },
    [
      beginRequest,
      canLoadAuthenticatedOrgData,
      markOrganizationPolicyHistorySettled,
      online,
      orgManagerActions,
      setError,
      setLoading,
      setOrganizationPolicyHistory,
    ],
  );

  return {
    paintLocalOrganizationPolicyHistory,
    refreshOrganizationPolicyHistory,
  };
}
