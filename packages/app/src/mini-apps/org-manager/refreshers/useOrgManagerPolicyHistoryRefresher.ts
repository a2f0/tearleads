import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
} from "react";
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
async function resolveDeclinedPolicyHistory(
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

async function runLocalFirstPolicyHistoryLoad(
  ctx: PolicyHistoryLoadContext,
): Promise<void> {
  const localPage = await ctx.actions.loadLocalPolicyHistory();
  if (!ctx.isCurrentRequest()) {
    return;
  }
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

  const remotePage = await ctx.actions.loadPolicyHistory();
  if (!ctx.isCurrentRequest()) {
    return;
  }
  if (remotePage !== null) {
    applyMergedPolicyHistory(ctx.setHistory, remotePage, "remote");
    return;
  }
  await resolveDeclinedPolicyHistory(ctx);
}

function useLocalPolicyHistoryPainter(input: {
  readonly actions: PolicyHistoryActions;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly markSettled: () => void;
  readonly organizationId: string | null;
  readonly setHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
}) {
  const {
    actions,
    canLoadAuthenticatedOrgData,
    markSettled,
    organizationId,
    setHistory,
  } = input;
  const organizationIdRef = useRef(organizationId);
  organizationIdRef.current = organizationId;
  const mountedRef = useRef(true);
  const localPaintSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      localPaintSeqRef.current += 1;
    };
  }, []);

  return useCallback(async () => {
    if (!canLoadAuthenticatedOrgData || !organizationId) {
      return;
    }
    const requestSeq = ++localPaintSeqRef.current;
    const expectedOrgId = organizationId;
    try {
      const localPage = await actions.loadLocalPolicyHistory();
      if (
        !mountedRef.current ||
        requestSeq !== localPaintSeqRef.current ||
        organizationIdRef.current !== expectedOrgId ||
        localPage === null ||
        localPage.organizationId !== expectedOrgId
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
    canLoadAuthenticatedOrgData,
    markSettled,
    organizationId,
    setHistory,
  ]);
}

/**
 * Local-first organization policy history refresher and non-cancelling local
 * snapshot painter:
 * - `refreshOrganizationPolicyHistory` paints any verified local snapshot first
 *   (frame-1 zero-HTTP render, works offline), then reconciles against the
 *   server when online while retaining last-known-good local state on a
 *   transient null decline.
 * - `paintLocalOrganizationPolicyHistory` repaints SQLite snapshots when
 *   progressive parallel verification or background warming commits without
 *   cancelling an in-flight foreground refresh.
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
        });
      } catch (nextError) {
        if (isCurrentRequest()) {
          setOrganizationPolicyHistory(null);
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
