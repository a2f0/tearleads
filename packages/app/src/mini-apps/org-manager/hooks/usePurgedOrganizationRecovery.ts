import {
  type EngineClient,
  PurgedOrganizationRecoveryBillingRequiredError,
  resolveOrganizationBillingView,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import { useOrganizationBillingState } from "../../../providers/billing/BillingProvider";
import {
  loadEngineBilling,
  startEngineTrial,
} from "../../../providers/engine/engineOrgBilling";
import { recoverEnginePurgedOrganization } from "../../../providers/engine/enginePurgedOrgRecovery";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  idlePurgeRecoveryState,
  isPurgeRecoveryPersistencePending,
  isPurgeRecoveryRunning,
  type PurgeRecoveryEvent,
  type PurgeRecoveryState,
  purgeRecoveryError,
  purgeRecoveryStateForScope,
  purgeRecoveryTarget,
  type RecoveryTarget,
  transitionPurgeRecovery,
} from "../model/purgeRecoveryMachine";

interface RecoveryAttempt {
  completionScopeKey: string | null;
  promise: Promise<boolean>;
  readonly sourceScopeKey: string;
  readonly token: symbol;
}

type RecoveryDispatch = Dispatch<PurgeRecoveryEvent>;
type LogError = (message: string | Error, cause?: unknown) => void;

function recoveryMessage(state: PurgeRecoveryState): string | null {
  switch (state.status) {
    case "preparing":
      return ORG_MANAGER_LABELS.purgeRecoveryPreparing;
    case "awaiting-billing":
      return ORG_MANAGER_LABELS.purgeRecoveryBillingRequired;
    case "finalizing":
      return ORG_MANAGER_LABELS.purgeRecoveryFinalizing;
    case "failed":
      if (state.persistencePending) return null;
      return state.target
        ? ORG_MANAGER_LABELS.purgeRecoveryBillingRequired
        : null;
    case "idle":
      return null;
  }
}

function useReplacementBilling(
  targetOrganizationId: string | null,
  tearleads: ReturnType<typeof useTearleads>,
  logError: LogError,
) {
  const engineClient = useIdentityEngineClient();
  const client = useMemo(
    () => ({
      network: tearleads.network,
      organizations: {
        loadBilling: () => {
          if (!targetOrganizationId || !engineClient) {
            return Promise.resolve(null);
          }
          return loadEngineBilling(engineClient, targetOrganizationId);
        },
        startTrial: () => {
          if (!targetOrganizationId || !engineClient) {
            return Promise.resolve(null);
          }
          return startEngineTrial(engineClient, targetOrganizationId);
        },
      },
    }),
    [engineClient, targetOrganizationId, tearleads],
  );
  const billing = useOrganizationBillingState(
    client,
    targetOrganizationId,
    logError,
  );
  return {
    ...billing,
    view: billing.billing
      ? resolveOrganizationBillingView(billing.billing, Date.now())
      : null,
  };
}

function handleRecoveryError(input: {
  readonly dispatch: RecoveryDispatch;
  readonly error: unknown;
  readonly logError: LogError;
  readonly persistencePending: boolean;
  readonly scopeIsCurrent: boolean;
  readonly scopeKey: string;
  readonly target: RecoveryTarget | null;
}): boolean {
  if (!input.scopeIsCurrent) return false;
  if (input.error instanceof PurgedOrganizationRecoveryBillingRequiredError) {
    input.dispatch({
      scopeKey: input.scopeKey,
      target: {
        containerId: input.error.replacementContainerId,
        organizationId: input.error.replacementOrganizationId,
      },
      type: "billing-required",
    });
    return false;
  }
  input.logError("Failed to recover purged organization", input.error);
  input.dispatch({
    error: ORG_MANAGER_LABELS.purgeRecoveryFailed,
    persistencePending: input.persistencePending,
    scopeKey: input.scopeKey,
    target: input.target,
    type: "failed",
  });
  return false;
}

function recoveryScopeKey(userId: string, organizationId: string): string {
  return `${userId}:${organizationId}`;
}

function attemptCoversScope(
  attempt: RecoveryAttempt,
  scopeKey: string,
): boolean {
  return (
    attempt.sourceScopeKey === scopeKey ||
    attempt.completionScopeKey === scopeKey
  );
}

interface RecoveryAttemptInput {
  readonly apiBaseUrl: string | undefined;
  readonly billingReady: boolean;
  readonly dispatch: RecoveryDispatch;
  readonly engineClient: EngineClient | null;
  readonly logError: LogError;
  readonly organizationId: string;
  readonly persistenceTarget: RecoveryTarget | null;
  readonly persistSession: () => Promise<boolean>;
  readonly scopeKey: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly userId: string | null;
}

interface RecoveryExecution {
  readonly stateScopeKey: string;
  readonly target: RecoveryTarget;
}

interface RecoveryAttemptRuntime extends RecoveryAttemptInput {
  readonly attempt: RecoveryAttempt;
  readonly attemptRef: { current: RecoveryAttempt | null };
  readonly scopeKeyRef: { readonly current: string };
}

async function resolveRecoveryExecution(
  input: RecoveryAttemptRuntime,
): Promise<RecoveryExecution | null> {
  if (input.persistenceTarget) {
    return { stateScopeKey: input.scopeKey, target: input.persistenceTarget };
  }
  if (!input.userId || !input.engineClient) return null;
  const recovered = await recoverEnginePurgedOrganization({
    apiBaseUrl: input.apiBaseUrl,
    client: input.engineClient,
    organizationId: input.organizationId,
    organizationProfileName: ORG_MANAGER_LABELS.recoveredOrganizationName,
    tearleads: input.tearleads,
  });
  if (!recovered) return null;
  const stateScopeKey = recoveryScopeKey(
    input.userId,
    recovered.organizationId,
  );
  input.attempt.completionScopeKey = stateScopeKey;
  if (!attemptCoversScope(input.attempt, input.scopeKeyRef.current))
    return null;
  const target: RecoveryTarget = recovered;
  input.dispatch({
    scopeKey: stateScopeKey,
    target,
    type: "persistence-pending",
  });
  return { stateScopeKey, target };
}

async function executeRecoveryAttempt(
  input: RecoveryAttemptRuntime,
): Promise<boolean> {
  let execution: RecoveryExecution | null = null;
  input.dispatch({
    billingReady: input.billingReady,
    scopeKey: input.scopeKey,
    type: "start",
  });
  try {
    execution = await resolveRecoveryExecution(input);
    if (!execution) {
      if (attemptCoversScope(input.attempt, input.scopeKeyRef.current)) {
        input.dispatch({ scopeKey: input.scopeKey, type: "aborted" });
      }
      return false;
    }
    if (!(await input.persistSession())) {
      throw new Error("Recovered organization session was not persisted");
    }
    if (!attemptCoversScope(input.attempt, input.scopeKeyRef.current)) {
      return false;
    }
    input.dispatch({ scopeKey: execution.stateScopeKey, type: "completed" });
    return true;
  } catch (error) {
    const stateScopeKey = execution?.stateScopeKey ?? input.scopeKey;
    const target = execution?.target ?? input.persistenceTarget;
    return handleRecoveryError({
      dispatch: input.dispatch,
      error,
      logError: input.logError,
      persistencePending: target !== null,
      scopeIsCurrent: attemptCoversScope(
        input.attempt,
        input.scopeKeyRef.current,
      ),
      scopeKey: stateScopeKey,
      target,
    });
  } finally {
    if (input.attemptRef.current?.token === input.attempt.token) {
      input.attemptRef.current = null;
    }
  }
}

function useRecoveryAttempt(input: RecoveryAttemptInput) {
  const attemptRef = useRef<RecoveryAttempt | null>(null);
  const scopeKeyRef = useRef(input.scopeKey);
  scopeKeyRef.current = input.scopeKey;
  return useCallback((): Promise<boolean> => {
    const existing = attemptRef.current;
    if (existing && attemptCoversScope(existing, input.scopeKey)) {
      return existing.promise;
    }
    const token = Symbol("purge-recovery-attempt");
    const attempt: RecoveryAttempt = {
      completionScopeKey: null,
      promise: Promise.resolve(false),
      sourceScopeKey: input.scopeKey,
      token,
    };
    const promise = executeRecoveryAttempt({
      ...input,
      attempt,
      attemptRef,
      scopeKeyRef,
    });
    attempt.promise = promise;
    attemptRef.current = attempt;
    return promise;
  }, [input]);
}

function resolveAutomaticRecoverySignal(input: {
  readonly currentState: PurgeRecoveryState;
  readonly enabled: boolean;
  readonly replacementBilling: ReturnType<typeof useReplacementBilling>;
  readonly sourceBilling: unknown;
  readonly sourceIsPurged: boolean;
  readonly userId: string | null;
}): unknown {
  if (isPurgeRecoveryPersistencePending(input.currentState)) return null;
  if (purgeRecoveryTarget(input.currentState)) {
    return input.replacementBilling.view?.canSync
      ? input.replacementBilling.billing
      : null;
  }
  return input.sourceIsPurged && input.enabled && input.userId
    ? input.sourceBilling
    : null;
}

function useRecoveryAttemptInput(params: {
  readonly apiBaseUrl: string | undefined;
  readonly billingReady: boolean;
  readonly currentState: PurgeRecoveryState;
  readonly dispatch: RecoveryDispatch;
  readonly engineClient: EngineClient | null;
  readonly logError: RecoveryAttemptInput["logError"];
  readonly organizationId: string;
  readonly persistSession: RecoveryAttemptInput["persistSession"];
  readonly scopeKey: string;
  readonly tearleads: RecoveryAttemptInput["tearleads"];
  readonly userId: string | null;
}): RecoveryAttemptInput {
  const {
    apiBaseUrl,
    billingReady,
    currentState,
    dispatch,
    engineClient,
    logError,
    organizationId,
    persistSession,
    scopeKey,
    tearleads,
    userId,
  } = params;
  const persistenceTarget = isPurgeRecoveryPersistencePending(currentState)
    ? purgeRecoveryTarget(currentState)
    : null;
  return useMemo(
    () => ({
      apiBaseUrl,
      billingReady,
      dispatch,
      engineClient,
      logError,
      organizationId,
      persistenceTarget,
      persistSession,
      scopeKey,
      tearleads,
      userId,
    }),
    [
      apiBaseUrl,
      billingReady,
      dispatch,
      engineClient,
      logError,
      organizationId,
      persistenceTarget,
      persistSession,
      scopeKey,
      tearleads,
      userId,
    ],
  );
}

/** Coordinates the app-owned handoff around the SDK's durable recovery. */
export function usePurgedOrganizationRecovery(input: {
  readonly organizationId: string;
  readonly enabled: boolean;
  readonly sourceBilling: {
    readonly billing:
      | Parameters<typeof resolveOrganizationBillingView>[0]
      | null;
    readonly error: string | null;
    readonly loading: boolean;
    readonly refresh: () => Promise<void>;
    readonly startTrial: () => Promise<boolean>;
    readonly view: ReturnType<typeof resolveOrganizationBillingView> | null;
  };
  readonly userId: string | null;
}) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const { persistSession } = useIdentity();
  const { logError } = useLog();
  const scopeKey = recoveryScopeKey(
    input.userId ?? "signed-out",
    input.organizationId,
  );
  const [state, dispatch] = useReducer(
    transitionPurgeRecovery,
    scopeKey,
    idlePurgeRecoveryState,
  );
  const currentState = purgeRecoveryStateForScope(state, scopeKey);
  const target = purgeRecoveryTarget(currentState);
  const targetOrganizationId = target?.organizationId ?? null;
  const replacementBilling = useReplacementBilling(
    targetOrganizationId,
    tearleads,
    logError,
  );
  const attemptedSignalRef = useRef<unknown>(null);
  const runRecovery = useRecoveryAttempt(
    useRecoveryAttemptInput({
      apiBaseUrl,
      billingReady: replacementBilling.view?.canSync ?? false,
      currentState,
      dispatch,
      engineClient,
      logError,
      organizationId: input.organizationId,
      persistSession,
      scopeKey,
      tearleads,
      userId: input.userId,
    }),
  );

  const sourceIsPurged = input.sourceBilling.view?.status === "purged";
  const recoverySignal = resolveAutomaticRecoverySignal({
    currentState,
    enabled: input.enabled,
    replacementBilling,
    sourceBilling: input.sourceBilling.billing,
    sourceIsPurged,
    userId: input.userId,
  });

  useEffect(() => {
    attemptedSignalRef.current = null;
    dispatch({ scopeKey, type: "reset" });
  }, [scopeKey]);

  useEffect(() => {
    if (!recoverySignal || attemptedSignalRef.current === recoverySignal) {
      return;
    }
    attemptedSignalRef.current = recoverySignal;
    void runRecovery();
  }, [recoverySignal, runRecovery]);

  const retry = useCallback(() => {
    void runRecovery();
  }, [runRecovery]);
  const billingRefresh = target
    ? replacementBilling.refresh
    : input.sourceBilling.refresh;
  const refresh = useCallback(async () => {
    await billingRefresh();
    await runRecovery();
  }, [billingRefresh, runRecovery]);

  const active = target !== null || (input.enabled && sourceIsPurged);
  return {
    active,
    billing: target ? replacementBilling : input.sourceBilling,
    error: purgeRecoveryError(currentState),
    finalize: runRecovery,
    message: recoveryMessage(currentState),
    recovering: isPurgeRecoveryRunning(currentState),
    refresh,
    replacement: target,
    retry,
  };
}
