/**
 * Two-step inline Stripe subscription cancellation
 * (`billing/useCancelSubscription.ts`). Only one cancel request can be in
 * flight per scope; double-clicking Confirm before React re-renders finds the
 * machine already in `cancelling`.
 *
 * | status     | ask        | dismiss | confirm    | scheduled | failed     | reset |
 * | ---------- | ---------- | ------- | ---------- | --------- | ---------- | ----- |
 * | idle       | confirming | -       | -          | -         | -          | idle  |
 * | confirming | confirming | idle    | cancelling | -         | -          | idle  |
 * | cancelling | -          | -       | -          | scheduled | confirming | idle  |
 * | scheduled  | -          | -       | -          | -         | -          | idle  |
 */
export type CancelSubscriptionMachineState =
  | { readonly status: "idle" }
  | { readonly error: string | null; readonly status: "confirming" }
  | { readonly status: "cancelling" }
  | { readonly cancelAt: number | null; readonly status: "scheduled" };

export type CancelSubscriptionEvent =
  | { readonly type: "ask" }
  | { readonly type: "dismiss" }
  | { readonly type: "confirm" }
  | { readonly cancelAt: number | null; readonly type: "scheduled" }
  | { readonly error: string; readonly type: "failed" }
  | { readonly type: "reset" };

export const IDLE_CANCEL_SUBSCRIPTION: CancelSubscriptionMachineState = {
  status: "idle",
};

export function transitionCancelSubscription(
  state: CancelSubscriptionMachineState,
  event: CancelSubscriptionEvent,
): CancelSubscriptionMachineState {
  switch (event.type) {
    case "ask":
      return state.status === "idle" || state.status === "confirming"
        ? { error: null, status: "confirming" }
        : state;
    case "dismiss":
      return state.status === "confirming" ? IDLE_CANCEL_SUBSCRIPTION : state;
    case "confirm":
      return state.status === "confirming" ? { status: "cancelling" } : state;
    case "scheduled":
      return state.status === "cancelling"
        ? { cancelAt: event.cancelAt, status: "scheduled" }
        : state;
    case "failed":
      return state.status === "cancelling"
        ? { error: event.error, status: "confirming" }
        : state;
    case "reset":
      return state.status === "idle" ? state : IDLE_CANCEL_SUBSCRIPTION;
  }
}
