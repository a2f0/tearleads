import type {
  DomainScope,
  EngineClient,
  RecoverySummary,
} from "@tearleads/client-sdk";

export interface EngineRecoveryScope {
  readonly domainScope: DomainScope;
  readonly engineClient: EngineClient;
  readonly scopeKey: string;
}

export type FullEngineRecoveryState =
  | { readonly status: "idle" }
  | { readonly engineClient: EngineClient; readonly status: "unsupported" }
  | {
      readonly scope: EngineRecoveryScope;
      readonly status: "loading";
      readonly support: "pending" | "supported";
    }
  | {
      readonly scope: EngineRecoveryScope;
      readonly status: "ready";
      readonly summary: RecoverySummary;
    }
  | { readonly scope: EngineRecoveryScope; readonly status: "failed" };

export type FullEngineRecoveryEvent =
  | { readonly type: "clear" }
  | { readonly scope: EngineRecoveryScope; readonly type: "start" }
  | {
      readonly scope: EngineRecoveryScope;
      readonly summary: RecoverySummary | null;
      readonly type: "loaded";
    }
  | { readonly scope: EngineRecoveryScope; readonly type: "failed" };

export const INITIAL_ENGINE_RECOVERY_STATE: FullEngineRecoveryState = {
  status: "idle",
};

function sameRecoveryScope(
  left: EngineRecoveryScope,
  right: EngineRecoveryScope,
): boolean {
  return (
    left.engineClient === right.engineClient &&
    left.domainScope === right.domainScope &&
    left.scopeKey === right.scopeKey
  );
}

function isActiveScopeState(
  state: FullEngineRecoveryState,
  scope: EngineRecoveryScope,
): boolean {
  return (
    (state.status === "loading" || state.status === "ready") &&
    sameRecoveryScope(state.scope, scope)
  );
}

function startEngineRecoveryState(
  state: FullEngineRecoveryState,
  scope: EngineRecoveryScope,
): FullEngineRecoveryState {
  if (state.status === "ready" && sameRecoveryScope(state.scope, scope)) {
    return state;
  }
  const hasSupportedSameClient =
    (state.status === "ready" &&
      state.scope.engineClient === scope.engineClient) ||
    (state.status === "loading" &&
      state.scope.engineClient === scope.engineClient &&
      state.support === "supported");
  return {
    scope,
    status: "loading",
    support: hasSupportedSameClient ? "supported" : "pending",
  };
}

export function transitionEngineRecoveryState(
  state: FullEngineRecoveryState,
  event: FullEngineRecoveryEvent,
): FullEngineRecoveryState {
  switch (event.type) {
    case "clear":
      return state.status === "idle" ? state : INITIAL_ENGINE_RECOVERY_STATE;
    case "start":
      return startEngineRecoveryState(state, event.scope);
    case "loaded":
      if (!isActiveScopeState(state, event.scope)) return state;
      return event.summary !== null
        ? { scope: event.scope, status: "ready", summary: event.summary }
        : { engineClient: event.scope.engineClient, status: "unsupported" };
    case "failed":
      return isActiveScopeState(state, event.scope)
        ? { scope: event.scope, status: "failed" }
        : state;
  }
}

export function selectEngineRecoveryView(
  state: FullEngineRecoveryState,
  currentScope: EngineRecoveryScope | null,
): {
  readonly summary: RecoverySummary | null;
  readonly support: "pending" | "supported" | "unsupported";
} {
  if (!currentScope) return { summary: null, support: "unsupported" };
  switch (state.status) {
    case "idle":
      return { summary: null, support: "pending" };
    case "unsupported":
      return {
        summary: null,
        support:
          state.engineClient === currentScope.engineClient
            ? "unsupported"
            : "pending",
      };
    case "loading":
      return {
        summary: null,
        support:
          state.scope.engineClient === currentScope.engineClient
            ? state.support
            : "pending",
      };
    case "ready":
      if (sameRecoveryScope(state.scope, currentScope)) {
        return { summary: state.summary, support: "supported" };
      }
      return {
        summary: null,
        support:
          state.scope.engineClient === currentScope.engineClient
            ? "supported"
            : "pending",
      };
    case "failed":
      return {
        summary: null,
        support: sameRecoveryScope(state.scope, currentScope)
          ? "unsupported"
          : "pending",
      };
  }
}
