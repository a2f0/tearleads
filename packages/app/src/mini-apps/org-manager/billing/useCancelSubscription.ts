import type { EngineClient } from "@tearleads/client-sdk";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import { cancelEngineStripeSubscription } from "../../../providers/engine/engineOrgBilling";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  type CancelSubscriptionEvent,
  type CancelSubscriptionMachineState,
  IDLE_CANCEL_SUBSCRIPTION,
  transitionCancelSubscription,
} from "../model/cancelSubscriptionMachine";

/**
 * Cancels the org's sync subscription from inside the panel (issue #1654).
 *
 * Deliberately NOT Stripe's hosted billing portal: the whole point of the
 * in-app checkout is that billing never leaves the window, and cancelling
 * needs no card entry — it is one server call — so there is nothing an
 * off-site page would buy here.
 *
 * The cancellation takes effect at the END of the paid period, so the org
 * keeps the sync it already paid for and RevenueCat flips the entitlement
 * through the same webhook path a lapsed renewal takes. That means success
 * does NOT change `canSync`, which is why this refreshes the billing snapshot
 * rather than assuming any immediate state change.
 */

export type CancelPhase =
  | { readonly kind: "idle" }
  /** Confirming — a cancellation is not something to trigger on one click. */
  | { readonly kind: "confirming" }
  | { readonly kind: "cancelling" }
  /**
   * Scheduled; access continues until the period closes. `cancelAt` is the
   * Unix-seconds end when Stripe reports one (null for an already-cancelling
   * subscription).
   */
  | { readonly kind: "scheduled"; readonly cancelAt: number | null };

export interface CancelSubscriptionState {
  readonly phase: CancelPhase;
  readonly error: string | null;
  readonly ask: () => void;
  readonly dismiss: () => void;
  readonly confirm: () => void;
}

function projectCancelPhase(
  state: CancelSubscriptionMachineState,
): CancelPhase {
  switch (state.status) {
    case "idle":
      return { kind: "idle" };
    case "confirming":
      return { kind: "confirming" };
    case "cancelling":
      return { kind: "cancelling" };
    case "scheduled":
      return { cancelAt: state.cancelAt, kind: "scheduled" };
  }
}

async function executeStripeCancellation(input: {
  readonly engineClient: EngineClient | null;
  readonly generationRef: { readonly current: number };
  readonly logError: (message: string, cause?: unknown) => void;
  readonly organizationId: string | undefined;
  readonly refresh: () => Promise<void>;
  readonly requestGeneration: number;
  readonly send: (
    event: CancelSubscriptionEvent,
  ) => CancelSubscriptionMachineState;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  try {
    let result: Awaited<
      ReturnType<typeof input.tearleads.organizations.cancelStripeSubscription>
    >;
    if (input.engineClient) {
      const resolvedOrgId =
        input.organizationId ?? input.tearleads.session.organizationId ?? null;
      result = resolvedOrgId
        ? await cancelEngineStripeSubscription(
            input.engineClient,
            resolvedOrgId,
          )
        : null;
    } else {
      result =
        input.organizationId === undefined
          ? await input.tearleads.organizations.cancelStripeSubscription()
          : await input.tearleads.organizations.cancelStripeSubscription(
              input.organizationId,
            );
    }
    if (input.generationRef.current !== input.requestGeneration) {
      return;
    }
    if (!result) {
      input.send({
        error: ORG_MANAGER_LABELS.billingCancelFailed,
        type: "failed",
      });
      return;
    }
    input.send({ cancelAt: result.cancelAt, type: "scheduled" });
  } catch (cancelError) {
    if (input.generationRef.current !== input.requestGeneration) {
      return;
    }
    input.logError("Failed to cancel the subscription", cancelError);
    input.send({
      error: ORG_MANAGER_LABELS.billingCancelFailed,
      type: "failed",
    });
    return;
  }
  try {
    await input.refresh();
  } catch (refreshError) {
    if (input.generationRef.current === input.requestGeneration) {
      input.logError("Failed to refresh after cancelling", refreshError);
    }
  }
}

export function useCancelSubscription(input: {
  readonly organizationId?: string;
  /** Re-reads billing so the panel reflects the scheduled end. */
  readonly refresh: () => Promise<void>;
  readonly userId?: string | null;
}): CancelSubscriptionState {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const { logError } = useLog();
  const { organizationId, refresh, userId } = input;
  const scopeKey = `${userId ?? ""}:${organizationId ?? ""}`;
  const [scopedState, setScopedState] = useState<{
    readonly scopeKey: string;
    readonly state: CancelSubscriptionMachineState;
  }>(() => ({ scopeKey, state: IDLE_CANCEL_SUBSCRIPTION }));
  const machineRef = useRef<CancelSubscriptionMachineState>(
    IDLE_CANCEL_SUBSCRIPTION,
  );
  const generationRef = useRef(0);

  const send = useCallback(
    (event: CancelSubscriptionEvent) => {
      const next = transitionCancelSubscription(machineRef.current, event);
      machineRef.current = next;
      setScopedState({ scopeKey, state: next });
      return next;
    },
    [scopeKey],
  );

  useLayoutEffect(() => {
    generationRef.current += 1;
    machineRef.current = IDLE_CANCEL_SUBSCRIPTION;
    setScopedState((current) =>
      current.scopeKey === scopeKey && current.state.status === "idle"
        ? current
        : { scopeKey, state: IDLE_CANCEL_SUBSCRIPTION },
    );
    return () => {
      generationRef.current += 1;
    };
  }, [scopeKey]);

  const ask = useCallback(() => {
    send({ type: "ask" });
  }, [send]);

  const dismiss = useCallback(() => {
    send({ type: "dismiss" });
  }, [send]);

  const confirm = useCallback(() => {
    const before = machineRef.current;
    const next = send({ type: "confirm" });
    if (before.status !== "confirming" || next.status !== "cancelling") {
      return;
    }
    void executeStripeCancellation({
      engineClient,
      generationRef,
      logError,
      organizationId,
      refresh,
      requestGeneration: generationRef.current,
      send,
      tearleads,
    });
  }, [engineClient, logError, organizationId, refresh, send, tearleads]);

  const current =
    scopedState.scopeKey === scopeKey
      ? scopedState.state
      : IDLE_CANCEL_SUBSCRIPTION;
  return {
    ask,
    confirm,
    dismiss,
    error: current.status === "confirming" ? current.error : null,
    phase: projectCancelPhase(current),
  };
}
