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
  | {
      readonly status: "enrolled";
      readonly scope: DeviceEncryptionKeyScope;
      readonly keys: readonly Uint8Array[];
    }
  | { readonly status: "removed"; readonly scope: DeviceEncryptionKeyScope };

export type UserEncryptionKeysEvent =
  | { readonly type: "set_scope"; readonly scope: DeviceEncryptionKeyScope }
  | {
      readonly type: "adopt_enrolled";
      readonly scope: DeviceEncryptionKeyScope;
      readonly keys: readonly Uint8Array[];
    }
  | { readonly type: "mark_removed"; readonly scope: DeviceEncryptionKeyScope };

export function isCompleteEncryptionScope(
  scope: DeviceEncryptionKeyScope,
): boolean {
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
  state: UserEncryptionKeysState,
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
export function transitionUserEncryptionKeys(
  state: UserEncryptionKeysState,
  event: UserEncryptionKeysEvent,
): UserEncryptionKeysState {
  if (event.type === "set_scope") {
    return applySetScope(state, event.scope);
  }
  if (!isCompleteEncryptionScope(event.scope)) return state;
  if (event.type === "mark_removed") {
    return sameEncryptionScope(state.scope, event.scope) &&
      state.status !== "removed"
      ? { status: "removed", scope: event.scope }
      : state;
  }
  if (
    isCompleteEncryptionScope(state.scope) &&
    !sameEncryptionScope(state.scope, event.scope)
  ) {
    return state;
  }
  return {
    status: "enrolled",
    scope: event.scope,
    keys: event.keys.length > 0 ? [...event.keys] : EMPTY_SECRET_KEYS,
  };
}
