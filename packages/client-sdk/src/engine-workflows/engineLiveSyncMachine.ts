export interface EngineLiveSyncConfigKey {
  readonly apiOrigin: string;
  readonly appKind: string;
  readonly deviceId: string;
  readonly userId: string;
}

export interface EngineLiveSyncTarget extends EngineLiveSyncConfigKey {
  readonly authToken: string;
  readonly credentialsFingerprint: string | null;
  readonly online: boolean;
  readonly organizationId: string;
  /** The host app is in the background, where the OS withholds the network. */
  readonly suspended: boolean;
}

function canConnect(target: EngineLiveSyncTarget): boolean {
  return target.online && !target.suspended;
}

export const DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS = 2_000;
const MAX_LIVE_SYNC_RETRY_DELAY_MS = 30_000;

export type EngineLiveSyncState =
  | {
      readonly generation: number;
      readonly status: "stopped";
    }
  | {
      readonly generation: number;
      readonly pendingTarget: EngineLiveSyncTarget | null;
      readonly retryAttempt: number;
      readonly startedConfig: EngineLiveSyncConfigKey;
      readonly status: "starting";
      readonly target: EngineLiveSyncTarget;
    }
  | {
      readonly generation: number;
      readonly retryAttempt: number;
      readonly status: "retrying";
      readonly target: EngineLiveSyncTarget;
    }
  | {
      readonly config: EngineLiveSyncConfigKey;
      readonly generation: number;
      readonly installedCredentialsFingerprint: string | null;
      readonly online: boolean;
      readonly sessionToken: string;
      readonly status: "active";
    };

export type EngineLiveSyncEvent =
  | { readonly type: "client-changed" }
  /** Another engine serves the same client. It was never asked to sync. */
  | { readonly type: "engine-restarted" }
  | {
      readonly target: EngineLiveSyncTarget | null;
      readonly type: "inputs-changed";
    }
  | { readonly generation: number; readonly type: "start-succeeded" }
  | {
      readonly baseRetryDelayMs?: number | undefined;
      readonly generation: number;
      readonly type: "start-failed";
    }
  | { readonly generation: number; readonly type: "retry-start" }
  | {
      readonly credentialsFingerprint: string;
      readonly generation: number;
      readonly type: "credentials-install-failed";
    };

export type EngineLiveSyncEffect =
  | {
      readonly generation: number;
      readonly target: EngineLiveSyncTarget;
      readonly type: "start";
    }
  | {
      readonly delayMs: number;
      readonly generation: number;
      readonly type: "schedule-retry";
    }
  | {
      readonly generation: number;
      readonly target: EngineLiveSyncTarget;
      readonly type: "set-session";
    }
  | {
      readonly generation: number;
      readonly target: EngineLiveSyncTarget;
      readonly type: "install-credentials";
    }
  | {
      /**
       * Let remote workflows already in flight finish first. Going offline
       * cancels them, which a suspended app need not do: its network still
       * works for a moment.
       */
      readonly afterWorkflows: boolean;
      readonly generation: number;
      readonly online: boolean;
      readonly type: "set-online";
    }
  | { readonly generation: number; readonly type: "logout" };

export interface EngineLiveSyncTransition {
  readonly effects: ReadonlyArray<EngineLiveSyncEffect>;
  readonly state: EngineLiveSyncState;
}

export const INITIAL_ENGINE_LIVE_SYNC_STATE: EngineLiveSyncState = {
  generation: 0,
  status: "stopped",
};

function configKeyOf(target: EngineLiveSyncTarget): EngineLiveSyncConfigKey {
  return {
    apiOrigin: target.apiOrigin,
    appKind: target.appKind,
    deviceId: target.deviceId,
    userId: target.userId,
  };
}

function sameConfigKey(
  a: EngineLiveSyncConfigKey,
  b: EngineLiveSyncConfigKey,
): boolean {
  return (
    a.apiOrigin === b.apiOrigin &&
    a.appKind === b.appKind &&
    a.deviceId === b.deviceId &&
    a.userId === b.userId
  );
}

function setOnlineEffect(
  generation: number,
  target: EngineLiveSyncTarget,
): EngineLiveSyncEffect {
  return {
    afterWorkflows: target.online && target.suspended,
    generation,
    online: canConnect(target),
    type: "set-online",
  };
}

function startTarget(
  generation: number,
  target: EngineLiveSyncTarget,
  retryAttempt = 0,
): EngineLiveSyncTransition {
  return {
    effects: [{ generation, target, type: "start" }],
    state: {
      generation,
      pendingTarget: null,
      retryAttempt,
      startedConfig: configKeyOf(target),
      status: "starting",
      target,
    },
  };
}

function retryDelayMsForAttempt(
  attempt: number,
  baseDelayMs = DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS,
): number {
  const scaled = baseDelayMs * 2 ** Math.min(attempt, 10);
  return Math.min(MAX_LIVE_SYNC_RETRY_DELAY_MS, scaled);
}

function stopWithLogout(generation: number): EngineLiveSyncTransition {
  const nextGeneration = generation + 1;
  return {
    effects: [{ generation: nextGeneration, type: "logout" }],
    state: { generation: nextGeneration, status: "stopped" },
  };
}

function transitionActiveInputs(
  state: Extract<EngineLiveSyncState, { readonly status: "active" }>,
  target: EngineLiveSyncTarget | null,
): EngineLiveSyncTransition {
  if (!target) {
    return stopWithLogout(state.generation);
  }
  if (!sameConfigKey(state.config, configKeyOf(target))) {
    return canConnect(target)
      ? startTarget(state.generation + 1, target)
      : stopWithLogout(state.generation);
  }
  const effects: Array<EngineLiveSyncEffect> = [];
  let nextSessionToken = state.sessionToken;
  if (target.authToken !== state.sessionToken) {
    nextSessionToken = target.authToken;
    effects.push({
      generation: state.generation,
      target,
      type: "set-session",
    });
  }
  let nextCredentialsFp = state.installedCredentialsFingerprint;
  if (
    target.credentialsFingerprint !== null &&
    target.credentialsFingerprint !== state.installedCredentialsFingerprint
  ) {
    nextCredentialsFp = target.credentialsFingerprint;
    effects.push({
      generation: state.generation,
      target,
      type: "install-credentials",
    });
  }
  if (canConnect(target) !== state.online) {
    effects.push(setOnlineEffect(state.generation, target));
  }
  if (effects.length === 0) {
    return { effects, state };
  }
  return {
    effects,
    state: {
      ...state,
      installedCredentialsFingerprint: nextCredentialsFp,
      online: canConnect(target),
      sessionToken: nextSessionToken,
    },
  };
}

function transitionInputsChanged(
  state: EngineLiveSyncState,
  target: EngineLiveSyncTarget | null,
): EngineLiveSyncTransition {
  switch (state.status) {
    case "stopped":
      return target && canConnect(target)
        ? startTarget(state.generation + 1, target)
        : { effects: [], state };
    case "starting":
      return target
        ? { effects: [], state: { ...state, pendingTarget: target } }
        : stopWithLogout(state.generation);
    case "retrying":
      if (!target || !canConnect(target)) {
        return {
          effects: [],
          state: { generation: state.generation + 1, status: "stopped" },
        };
      }
      if (sameConfigKey(configKeyOf(state.target), configKeyOf(target))) {
        // Keep the pending retry timer and backoff count intact when only the
        // session token or credentials changed for the same sync config.
        return { effects: [], state: { ...state, target } };
      }
      return startTarget(state.generation + 1, target);
    case "active":
      return transitionActiveInputs(state, target);
    default:
      return assertNever(state);
  }
}

function transitionStartSucceeded(
  state: EngineLiveSyncState,
  generation: number,
): EngineLiveSyncTransition {
  if (state.status !== "starting" || state.generation !== generation) {
    return { effects: [], state };
  }
  const effective = state.pendingTarget ?? state.target;
  if (!sameConfigKey(state.startedConfig, configKeyOf(effective))) {
    return canConnect(effective)
      ? startTarget(state.generation + 1, effective)
      : stopWithLogout(state.generation);
  }
  const effects: Array<EngineLiveSyncEffect> = [];
  if (effective.authToken !== state.target.authToken) {
    effects.push({
      generation: state.generation,
      target: effective,
      type: "set-session",
    });
  }
  if (effective.credentialsFingerprint !== null) {
    effects.push({
      generation: state.generation,
      target: effective,
      type: "install-credentials",
    });
  }
  if (!canConnect(effective)) {
    effects.push(setOnlineEffect(state.generation, effective));
  }
  return {
    effects,
    state: {
      config: state.startedConfig,
      generation: state.generation,
      installedCredentialsFingerprint: effective.credentialsFingerprint,
      online: canConnect(effective),
      sessionToken: effective.authToken,
      status: "active",
    },
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled engine live sync value: ${JSON.stringify(value)}`);
}

/**
 * Pure state machine governing Rust engine live sync (`syncStart`,
 * `syncSetSession`, `syncInstallCredentials`, `syncLogout`). Every start/stop
 * boundary bumps a monotonic `generation` so late responses from superseded
 * sync sessions never overwrite newer state.
 */
export function transitionEngineLiveSyncState(
  state: EngineLiveSyncState,
  event: EngineLiveSyncEvent,
): EngineLiveSyncTransition {
  switch (event.type) {
    case "client-changed":
    case "engine-restarted":
      return {
        effects: [],
        state: { generation: state.generation + 1, status: "stopped" },
      };
    case "inputs-changed":
      return transitionInputsChanged(state, event.target);
    case "start-succeeded":
      return transitionStartSucceeded(state, event.generation);
    case "start-failed": {
      if (
        state.status !== "starting" ||
        state.generation !== event.generation
      ) {
        return { effects: [], state };
      }
      const nextTarget = state.pendingTarget ?? state.target;
      if (!canConnect(nextTarget)) {
        // Sync starts again once the inputs can connect, not on a timer.
        return {
          effects: [],
          state: { generation: state.generation + 1, status: "stopped" },
        };
      }
      const delayMs = retryDelayMsForAttempt(
        state.retryAttempt,
        event.baseRetryDelayMs,
      );
      return {
        effects: [
          {
            delayMs,
            generation: state.generation,
            type: "schedule-retry",
          },
        ],
        state: {
          generation: state.generation,
          retryAttempt: state.retryAttempt + 1,
          status: "retrying",
          target: nextTarget,
        },
      };
    }
    case "retry-start":
      if (
        state.status !== "retrying" ||
        state.generation !== event.generation
      ) {
        return { effects: [], state };
      }
      return startTarget(
        state.generation + 1,
        state.target,
        state.retryAttempt,
      );
    case "credentials-install-failed":
      if (
        state.status !== "active" ||
        state.generation !== event.generation ||
        state.installedCredentialsFingerprint !== event.credentialsFingerprint
      ) {
        return { effects: [], state };
      }
      return {
        effects: [],
        state: { ...state, installedCredentialsFingerprint: null },
      };
    default:
      return assertNever(event);
  }
}
