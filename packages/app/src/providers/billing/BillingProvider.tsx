import {
  type OrganizationBillingView,
  resolveOrganizationBillingView,
  type SyncBillingGate,
} from "@tearleads/client-sdk";
import {
  loadEngineBilling,
  startEngineTrial,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createContext,
  type Dispatch,
  type PropsWithChildren,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useCryptoSession } from "../crypto/CryptoSessionProvider";
import { useOptionalEngineHost } from "../engine/EngineProvider";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import { useLog } from "../logging/LogProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { BILLING_LABELS } from "./billingLabels";
import {
  type BillingClient,
  type BillingReadRequest,
  type BillingRequestGuard,
  emptyBillingState,
  type BillingLogError as LogError,
  type OrganizationBillingContextValue,
  readRequestIsCurrent,
  retainBillingState,
  type ScopedBillingState,
  trialRequestIsCurrent,
} from "./billingProviderState";

type LoadedBilling = Awaited<
  ReturnType<BillingClient["organizations"]["loadBilling"]>
>;

function applyLoadedBilling(
  setState: Dispatch<SetStateAction<ScopedBillingState>>,
  organizationId: string,
  next: LoadedBilling,
  blockVersion: number,
): void {
  const validBilling = next?.organizationId === organizationId ? next : null;
  if (validBilling) {
    setState({
      organizationId,
      billing: validBilling,
      blockVersion,
      loading: false,
      error: null,
    });
    return;
  }
  setState(
    retainBillingState(organizationId, false, BILLING_LABELS.failedLoadBilling),
  );
}

function applyFailedBillingLoad(params: {
  client: BillingClient;
  loadError: unknown;
  logError: LogError;
  organizationId: string;
  setState: Dispatch<SetStateAction<ScopedBillingState>>;
}): void {
  // A background read: offline, the fetch failure is expected, not a defect.
  if (params.client.network.online) {
    params.logError("Failed to load organization billing", params.loadError);
  }
  params.setState(
    retainBillingState(
      params.organizationId,
      false,
      BILLING_LABELS.failedLoadBilling,
    ),
  );
}

function useBillingRefresh(
  client: BillingClient,
  organizationId: string | null,
  guard: BillingRequestGuard,
  blockVersionRef: { readonly current: number },
  setState: Dispatch<SetStateAction<ScopedBillingState>>,
  logError: LogError,
): () => Promise<void> {
  return useCallback(async () => {
    if (guard.activeOrganizationIdRef.current !== organizationId) {
      return;
    }
    if (!organizationId) {
      setState(emptyBillingState(null));
      return;
    }
    const blockVersion = blockVersionRef.current;
    const request: BillingReadRequest = {
      billingMutationVersion: guard.billingMutationVersionRef.current,
      organizationId,
      requestId: ++guard.readRequestIdRef.current,
      scopeGeneration: guard.scopeGenerationRef.current,
    };
    setState(retainBillingState(organizationId, true, null));
    try {
      const next = await client.organizations.loadBilling();
      if (readRequestIsCurrent(guard, request)) {
        applyLoadedBilling(setState, organizationId, next, blockVersion);
      }
    } catch (loadError) {
      if (readRequestIsCurrent(guard, request)) {
        applyFailedBillingLoad({
          client,
          loadError,
          logError,
          organizationId,
          setState,
        });
      }
    }
  }, [blockVersionRef, client, guard, logError, organizationId, setState]);
}

function useStartBillingTrial(
  client: BillingClient,
  organizationId: string | null,
  guard: BillingRequestGuard,
  blockVersionRef: { readonly current: number },
  setState: Dispatch<SetStateAction<ScopedBillingState>>,
  logError: LogError,
): () => Promise<boolean> {
  return useCallback(async (): Promise<boolean> => {
    if (
      !organizationId ||
      guard.activeOrganizationIdRef.current !== organizationId
    ) {
      return false;
    }
    const scopeGeneration = guard.scopeGenerationRef.current;
    const trialRequestId = ++guard.trialRequestIdRef.current;
    guard.billingMutationVersionRef.current++;
    setState(retainBillingState(organizationId, false, null));
    try {
      const next = await client.organizations.startTrial();
      if (
        !trialRequestIsCurrent(
          guard,
          organizationId,
          scopeGeneration,
          trialRequestId,
        )
      ) {
        return false;
      }
      guard.billingMutationVersionRef.current++;
      if (next?.organizationId === organizationId) {
        // Stamp at commit time (unlike refresh's start-time capture): a newly
        // activated trial supersedes any 402 refetch started while it ran.
        setState({
          organizationId,
          billing: next,
          blockVersion: blockVersionRef.current,
          loading: false,
          error: null,
        });
        return true;
      }
      setState(
        retainBillingState(
          organizationId,
          false,
          BILLING_LABELS.failedStartTrial,
        ),
      );
    } catch (trialError) {
      if (
        !trialRequestIsCurrent(
          guard,
          organizationId,
          scopeGeneration,
          trialRequestId,
        )
      ) {
        return false;
      }
      guard.billingMutationVersionRef.current++;
      logError("Failed to start the free trial", trialError);
      setState(
        retainBillingState(
          organizationId,
          false,
          BILLING_LABELS.failedStartTrial,
        ),
      );
    }
    return false;
  }, [blockVersionRef, client, guard, logError, organizationId, setState]);
}

const ZERO_BLOCK_VERSION_REF: { readonly current: number } = { current: 0 };

function useScopedBillingState(
  client: BillingClient,
  organizationId: string | null,
  logError: LogError,
  blockVersionRef: { readonly current: number } = ZERO_BLOCK_VERSION_REF,
): {
  readonly billingBlockVersion: number;
  readonly value: OrganizationBillingContextValue;
} {
  const [state, setState] = useState<ScopedBillingState>(() =>
    emptyBillingState(organizationId),
  );
  const activeOrganizationIdRef = useRef(organizationId);
  const billingMutationVersionRef = useRef(0);
  const readRequestIdRef = useRef(0);
  const scopeGenerationRef = useRef(0);
  const trialRequestIdRef = useRef(0);
  const guard = useMemo<BillingRequestGuard>(
    () => ({
      activeOrganizationIdRef,
      billingMutationVersionRef,
      readRequestIdRef,
      scopeGenerationRef,
      trialRequestIdRef,
    }),
    [],
  );
  const refresh = useBillingRefresh(
    client,
    organizationId,
    guard,
    blockVersionRef,
    setState,
    logError,
  );
  const startTrial = useStartBillingTrial(
    client,
    organizationId,
    guard,
    blockVersionRef,
    setState,
    logError,
  );

  useLayoutEffect(() => {
    activeOrganizationIdRef.current = organizationId;
    // Setup and cleanup both invalidate every request type across scope changes;
    // dedicated counters only order work within one organization scope.
    scopeGenerationRef.current++;
    return () => {
      scopeGenerationRef.current++;
    };
  }, [organizationId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const stateMatchesActiveOrganization =
    state.organizationId === organizationId;
  const billing = stateMatchesActiveOrganization ? state.billing : null;
  const billingBlockVersion = stateMatchesActiveOrganization
    ? state.blockVersion
    : 0;
  const loading = stateMatchesActiveOrganization
    ? state.loading
    : organizationId !== null;
  const error = stateMatchesActiveOrganization ? state.error : null;

  const value = useMemo(
    () => ({ billing, loading, error, refresh, startTrial }),
    [billing, loading, error, refresh, startTrial],
  );
  return { billingBlockVersion, value };
}

/**
 * Dependency-injected core of the billing provider. Billing methods on the SDK
 * facade operate on the active organization, so every result is scoped back to
 * the organization that initiated it. The returned value is memoized so this
 * root-level context reference stays stable across unrelated re-renders — only a
 * real billing/loading/error change churns it. Exported for direct hook testing
 * without the full SDK/session provider stack.
 */
export function useOrganizationBillingState(
  client: BillingClient,
  organizationId: string | null,
  logError: LogError,
): OrganizationBillingContextValue {
  return useScopedBillingState(client, organizationId, logError).value;
}

const OrganizationBillingContext =
  createContext<OrganizationBillingContextValue | null>(null);

type SyncBillingBlock = Pick<SyncBillingGate, "isBlockedForOrganization">;

/** Whether a payment block can be safely cleared in the active org's scope. */
export function syncBillingBlockAppliesToOrganization(
  block: SyncBillingBlock,
  organizationId: string,
): boolean {
  return block.isBlockedForOrganization(organizationId);
}

/**
 * Shares one billing snapshot for the active organization across the app: the
 * org-manager billing panel and the app-shell billing banner read the same
 * source and the same refresh, so a single GET backs both.
 */
export function BillingProvider({ children }: PropsWithChildren) {
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const tearleads = useTearleads();
  const engineHost = useOptionalEngineHost();
  const engineClient = useIdentityEngineClient();
  const { logError } = useLog();
  const { isAuthenticated, organizationId } = useCryptoSession();
  const rustEngineLifecycleOwned = Boolean(
    engineHost?.lifecycleSnapshot.hasLifecycleOwner,
  );
  const activeOrganizationId =
    isAuthenticated && (!rustEngineLifecycleOwned || engineClient !== null)
      ? organizationId
      : null;
  const billingClient = useMemo<BillingClient>(() => {
    if (!engineClient || !activeOrganizationId) {
      return tearleads;
    }
    const session = { apiBaseUrl, tearleads };
    return {
      network: tearleads.network,
      organizations: {
        loadBilling: () =>
          loadEngineBilling(engineClient, activeOrganizationId, session),
        startTrial: () =>
          startEngineTrial(engineClient, activeOrganizationId, session),
      },
    };
  }, [activeOrganizationId, apiBaseUrl, engineClient, tearleads]);
  const blockVersionRef = useRef(0);
  const { billingBlockVersion, value } = useScopedBillingState(
    billingClient,
    activeOrganizationId,
    logError,
    blockVersionRef,
  );
  const { billing, refresh } = value;

  // When a sync write is rejected for payment (HTTP 402), advance the block
  // version before refetching so a stale syncable snapshot from before the 402
  // (a delayed passive effect or an engine swap mid-refetch) cannot clear the
  // new block. Ignore blocks for a different org than the active one; an
  // unknown org (null) still refetches, since the active org is the usual sync
  // target.
  useEffect(
    () =>
      tearleads.syncBillingGate.subscribe((blockedOrganizationId) => {
        if (
          activeOrganizationId !== null &&
          (blockedOrganizationId === null ||
            blockedOrganizationId === activeOrganizationId)
        ) {
          blockVersionRef.current += 1;
          void refresh();
        }
      }),
    [activeOrganizationId, refresh, tearleads],
  );

  // Sync runs in the engine, which is where the API's refusals arrive. Another
  // engine has waits of its own, so nothing counts as reset for it yet.
  const redrivenOrganizationIdsRef = useRef(new Set<string>());
  useEffect(() => {
    redrivenOrganizationIdsRef.current.clear();
    return engineClient?.onPaymentRequired?.((blockedOrganizationId) =>
      tearleads.syncBillingGate.notifyPaymentRequired(blockedOrganizationId),
    );
  }, [engineClient, tearleads]);

  // On re-activation (billing recovered to a syncable state after a block): the
  // engine waits up to a minute between tries of a rejected write, so re-drive
  // every lane now, then clear this org so a later lapse re-signals instead of
  // being coalesced against the stale value. The server can go on refusing an
  // org whose snapshot says it can sync (a device clock that runs late, say).
  // Every refusal leads back here, so only the first one after a lapse resets
  // the engine's waits. Otherwise the two would answer each other without pause.
  // Keyed on `billing` and `billingBlockVersion` (not a derived `canSync`) so
  // any refetch started at or after the latest 402 clears a stale block even
  // when `canSync` never toggled — while snapshots predating the 402 are
  // ignored. A block naming another org remains intact until that organization
  // is active again.
  useEffect(() => {
    if (!billing || billingBlockVersion < blockVersionRef.current) {
      return;
    }
    const redrivenOrganizationIds = redrivenOrganizationIdsRef.current;
    const view = resolveOrganizationBillingView(billing, Date.now());
    if (!view.canSync) {
      redrivenOrganizationIds.delete(billing.organizationId);
      return;
    }
    const gate = tearleads.syncBillingGate;
    if (!syncBillingBlockAppliesToOrganization(gate, billing.organizationId)) {
      return;
    }
    if (engineClient && !redrivenOrganizationIds.has(billing.organizationId)) {
      redrivenOrganizationIds.add(billing.organizationId);
      void engineClient
        .dispatch({ method: "syncNow", resetBackoff: true })
        .catch(() => undefined);
    }
    gate.clearBlock(billing.organizationId);
  }, [billing, billingBlockVersion, engineClient, tearleads]);

  return (
    <OrganizationBillingContext.Provider value={value}>
      {children}
    </OrganizationBillingContext.Provider>
  );
}

/** The shared snapshot plus a per-render `view` derived with a fresh `Date.now()`. */
interface OrganizationBillingSnapshot extends OrganizationBillingContextValue {
  readonly view: OrganizationBillingView | null;
}

export function useOrganizationBilling(): OrganizationBillingSnapshot {
  const context = useContext(OrganizationBillingContext);
  if (!context) {
    throw new Error(
      "useOrganizationBilling must be used within a BillingProvider.",
    );
  }
  // Derived here — not stored in the (memoized) context value and not memoized on
  // `billing` — so `Date.now()` stays fresh for the trial countdown and sync
  // gating, while the context reference above remains stable.
  const view = context.billing
    ? resolveOrganizationBillingView(context.billing, Date.now())
    : null;
  return { ...context, view };
}
