export interface RecoveryTarget {
  readonly containerId: string;
  readonly organizationId: string;
}

/**
 * Purged-organization recovery lifecycle (`hooks/usePurgedOrganizationRecovery.ts`).
 *
 * | state            | start (unpaid)          | start (paid) | billing-required | persistence-pending | completed | failed | aborted          |
 * | ---------------- | ----------------------- | ------------ | ---------------- | ------------------- | --------- | ------ | ---------------- |
 * | idle             | preparing               | preparing    | awaiting-billing | finalizing(persist) | idle      | failed | idle             |
 * | preparing        | preparing               | preparing    | awaiting-billing | finalizing(persist) | idle      | failed | idle             |
 * | awaiting-billing | awaiting-billing(check) | finalizing   | awaiting-billing | finalizing(persist) | idle      | failed | awaiting-billing |
 * | finalizing       | finalizing              | finalizing   | awaiting-billing | finalizing(persist) | idle      | failed | awaiting-billing |
 * | failed           | preparing / awaiting    | finalizing   | awaiting-billing | finalizing(persist) | idle      | failed | failed           |
 *
 * Preserves the previous `target` reference whenever `containerId` and
 * `organizationId` are unchanged so downstream poll effects keep a stable
 * dependency identity.
 */
export type PurgeRecoveryState =
  | { readonly scopeKey: string; readonly status: "idle" }
  | { readonly scopeKey: string; readonly status: "preparing" }
  | {
      readonly checking: boolean;
      readonly scopeKey: string;
      readonly status: "awaiting-billing";
      readonly target: RecoveryTarget;
    }
  | {
      readonly persistencePending: boolean;
      readonly scopeKey: string;
      readonly status: "finalizing";
      readonly target: RecoveryTarget;
    }
  | {
      readonly error: string;
      readonly persistencePending: boolean;
      readonly scopeKey: string;
      readonly status: "failed";
      readonly target: RecoveryTarget | null;
    };

export type PurgeRecoveryEvent =
  | { readonly scopeKey: string; readonly type: "reset" }
  | {
      readonly billingReady: boolean;
      readonly scopeKey: string;
      readonly type: "start";
    }
  | {
      readonly scopeKey: string;
      readonly target: RecoveryTarget;
      readonly type: "billing-required";
    }
  | {
      readonly scopeKey: string;
      readonly target: RecoveryTarget;
      readonly type: "persistence-pending";
    }
  | { readonly scopeKey: string; readonly type: "completed" }
  | {
      readonly error: string;
      readonly persistencePending: boolean;
      readonly scopeKey: string;
      readonly target: RecoveryTarget | null;
      readonly type: "failed";
    }
  | { readonly scopeKey: string; readonly type: "aborted" };

export function idlePurgeRecoveryState(scopeKey: string): PurgeRecoveryState {
  return { scopeKey, status: "idle" };
}

export function purgeRecoveryStateForScope(
  state: PurgeRecoveryState,
  scopeKey: string,
): PurgeRecoveryState {
  return state.scopeKey === scopeKey ? state : idlePurgeRecoveryState(scopeKey);
}

export function purgeRecoveryTarget(
  state: PurgeRecoveryState,
): RecoveryTarget | null {
  switch (state.status) {
    case "awaiting-billing":
    case "finalizing":
    case "failed":
      return state.target;
    default:
      return null;
  }
}

export function isPurgeRecoveryPersistencePending(
  state: PurgeRecoveryState,
): boolean {
  return (
    (state.status === "finalizing" || state.status === "failed") &&
    state.persistencePending
  );
}

export function isPurgeRecoveryRunning(state: PurgeRecoveryState): boolean {
  return (
    state.status === "preparing" ||
    state.status === "finalizing" ||
    (state.status === "awaiting-billing" && state.checking)
  );
}

export function purgeRecoveryError(state: PurgeRecoveryState): string | null {
  return state.status === "failed" ? state.error : null;
}

function stableTarget(
  previous: RecoveryTarget | null,
  next: RecoveryTarget,
): RecoveryTarget {
  return previous !== null &&
    previous.containerId === next.containerId &&
    previous.organizationId === next.organizationId
    ? previous
    : next;
}

function startPurgeRecovery(
  scoped: PurgeRecoveryState,
  billingReady: boolean,
): PurgeRecoveryState {
  switch (scoped.status) {
    case "idle":
      return { scopeKey: scoped.scopeKey, status: "preparing" };
    case "preparing":
    case "finalizing":
      return scoped;
    case "awaiting-billing":
      if (billingReady) {
        return {
          persistencePending: false,
          scopeKey: scoped.scopeKey,
          status: "finalizing",
          target: scoped.target,
        };
      }
      return scoped.checking ? scoped : { ...scoped, checking: true };
    case "failed":
      if (scoped.persistencePending && scoped.target) {
        return {
          persistencePending: true,
          scopeKey: scoped.scopeKey,
          status: "finalizing",
          target: scoped.target,
        };
      }
      if (scoped.target) {
        return billingReady
          ? {
              persistencePending: false,
              scopeKey: scoped.scopeKey,
              status: "finalizing",
              target: scoped.target,
            }
          : {
              checking: true,
              scopeKey: scoped.scopeKey,
              status: "awaiting-billing",
              target: scoped.target,
            };
      }
      return { scopeKey: scoped.scopeKey, status: "preparing" };
  }
}

function abortPurgeRecovery(scoped: PurgeRecoveryState): PurgeRecoveryState {
  switch (scoped.status) {
    case "preparing":
      return idlePurgeRecoveryState(scoped.scopeKey);
    case "awaiting-billing":
      return scoped.checking ? { ...scoped, checking: false } : scoped;
    case "finalizing":
      return scoped.persistencePending
        ? scoped
        : {
            checking: false,
            scopeKey: scoped.scopeKey,
            status: "awaiting-billing",
            target: scoped.target,
          };
    default:
      return scoped;
  }
}

export function transitionPurgeRecovery(
  state: PurgeRecoveryState,
  event: PurgeRecoveryEvent,
): PurgeRecoveryState {
  if (event.type === "reset") {
    return state.status === "idle" && state.scopeKey === event.scopeKey
      ? state
      : idlePurgeRecoveryState(event.scopeKey);
  }
  const scoped = purgeRecoveryStateForScope(state, event.scopeKey);
  switch (event.type) {
    case "start":
      return startPurgeRecovery(scoped, event.billingReady);
    case "billing-required": {
      const target = stableTarget(purgeRecoveryTarget(scoped), event.target);
      if (
        scoped.status === "awaiting-billing" &&
        !scoped.checking &&
        scoped.target === target
      ) {
        return scoped;
      }
      return {
        checking: false,
        scopeKey: event.scopeKey,
        status: "awaiting-billing",
        target,
      };
    }
    case "persistence-pending":
      return {
        persistencePending: true,
        scopeKey: event.scopeKey,
        status: "finalizing",
        target: stableTarget(purgeRecoveryTarget(scoped), event.target),
      };
    case "completed":
      return idlePurgeRecoveryState(event.scopeKey);
    case "failed": {
      const previous = purgeRecoveryTarget(scoped);
      const nextTarget = event.target ?? previous;
      return {
        error: event.error,
        persistencePending: event.persistencePending,
        scopeKey: event.scopeKey,
        status: "failed",
        target: nextTarget ? stableTarget(previous, nextTarget) : null,
      };
    }
    case "aborted":
      return abortPurgeRecovery(scoped);
  }
}
