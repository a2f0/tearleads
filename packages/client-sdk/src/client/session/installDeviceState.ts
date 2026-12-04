/** The local storage + user scope that owns unwrapped user-key-epoch secrets. */
export interface DeviceEncryptionKeyScope {
  readonly databaseId: string | null;
  readonly rootFingerprint: string | null;
  readonly userId: string | null;
}

export const EMPTY_ENCRYPTION_SCOPE: DeviceEncryptionKeyScope = {
  databaseId: null,
  rootFingerprint: null,
  userId: null,
};

export const EMPTY_SECRET_KEYS: readonly Uint8Array[] = [];

export type UserEncryptionKeysState =
  | { readonly status: "unhydrated"; readonly scope: DeviceEncryptionKeyScope }
  | { readonly status: "unenrolled"; readonly scope: DeviceEncryptionKeyScope }
  | {
      readonly status: "enrolled";
      readonly scope: DeviceEncryptionKeyScope;
      readonly keys: readonly Uint8Array[];
    }
  | { readonly status: "removed"; readonly scope: DeviceEncryptionKeyScope }
  | { readonly status: "disposed" };

export type UserEncryptionKeysEvent =
  | { readonly type: "set_scope"; readonly scope: DeviceEncryptionKeyScope }
  | {
      readonly type: "adopt_enrolled";
      readonly scope: DeviceEncryptionKeyScope;
      readonly keys: readonly Uint8Array[];
    }
  | {
      readonly type: "mark_unenrolled";
      readonly scope: DeviceEncryptionKeyScope;
    }
  | { readonly type: "mark_removed"; readonly scope: DeviceEncryptionKeyScope }
  | { readonly type: "dispose" };

function isCompleteEncryptionScope(scope: DeviceEncryptionKeyScope): boolean {
  return (
    scope.databaseId !== null &&
    scope.rootFingerprint !== null &&
    scope.userId !== null
  );
}

export function sameEncryptionScope(
  left: DeviceEncryptionKeyScope,
  right: DeviceEncryptionKeyScope,
): boolean {
  return (
    isCompleteEncryptionScope(left) &&
    left.databaseId === right.databaseId &&
    left.rootFingerprint === right.rootFingerprint &&
    left.userId === right.userId
  );
}

export function initialUserEncryptionKeysState(): UserEncryptionKeysState {
  return { status: "unhydrated", scope: EMPTY_ENCRYPTION_SCOPE };
}

function applySetScope(
  state: Exclude<UserEncryptionKeysState, { readonly status: "disposed" }>,
  scope: DeviceEncryptionKeyScope,
): UserEncryptionKeysState {
  if (!isCompleteEncryptionScope(scope)) {
    return state.status === "unhydrated" &&
      !isCompleteEncryptionScope(state.scope)
      ? state
      : { status: "unhydrated", scope: EMPTY_ENCRYPTION_SCOPE };
  }
  return sameEncryptionScope(state.scope, scope)
    ? state
    : { status: "unhydrated", scope };
}

/**
 * Pure transition for the active install's unwrapped user-key-epoch secrets.
 *
 * Events carrying a stale scope (from a previous session, user, or database)
 * are ignored so late async completions cannot wipe or replace the current
 * session's keys.
 */
function equalSecretKeyLists(
  left: readonly Uint8Array[],
  right: readonly Uint8Array[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!a || !b || a.length !== b.length) return false;
    for (let j = 0; j < a.length; j += 1) {
      if (a[j] !== b[j]) return false;
    }
  }
  return true;
}

function isStaleEncryptionScope(
  currentScope: DeviceEncryptionKeyScope,
  eventScope: DeviceEncryptionKeyScope,
): boolean {
  return (
    isCompleteEncryptionScope(currentScope) &&
    !sameEncryptionScope(currentScope, eventScope)
  );
}

function applyAdoptEnrolled(
  state: Exclude<UserEncryptionKeysState, { readonly status: "disposed" }>,
  scope: DeviceEncryptionKeyScope,
  keys: readonly Uint8Array[],
): UserEncryptionKeysState {
  if (isStaleEncryptionScope(state.scope, scope)) return state;
  const nextKeys = keys.length > 0 ? [...keys] : EMPTY_SECRET_KEYS;
  if (sameEncryptionScope(state.scope, scope)) {
    if (state.status === "removed") return state;
    if (
      state.status === "enrolled" &&
      (nextKeys.length < state.keys.length ||
        equalSecretKeyLists(state.keys, nextKeys))
    ) {
      return state;
    }
  }
  return { status: "enrolled", scope, keys: nextKeys };
}

function applyMarkUnenrolled(
  state: Exclude<UserEncryptionKeysState, { readonly status: "disposed" }>,
  scope: DeviceEncryptionKeyScope,
): UserEncryptionKeysState {
  if (isStaleEncryptionScope(state.scope, scope)) return state;
  if (
    sameEncryptionScope(state.scope, scope) &&
    state.status !== "unhydrated"
  ) {
    return state;
  }
  return { status: "unenrolled", scope };
}

export function transitionUserEncryptionKeys(
  state: UserEncryptionKeysState,
  event: UserEncryptionKeysEvent,
): UserEncryptionKeysState {
  if (event.type === "dispose") {
    return state.status === "disposed" ? state : { status: "disposed" };
  }
  if (state.status === "disposed") {
    return event.type === "set_scope" && isCompleteEncryptionScope(event.scope)
      ? { status: "unhydrated", scope: event.scope }
      : state;
  }
  if (event.type === "set_scope") return applySetScope(state, event.scope);
  if (!isCompleteEncryptionScope(event.scope)) return state;
  if (event.type === "mark_removed") {
    return sameEncryptionScope(state.scope, event.scope) &&
      state.status !== "removed"
      ? { status: "removed", scope: event.scope }
      : state;
  }
  if (event.type === "mark_unenrolled") {
    return applyMarkUnenrolled(state, event.scope);
  }
  return applyAdoptEnrolled(state, event.scope, event.keys);
}
