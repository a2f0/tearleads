import {
  UserEncryptionKeysEventKind,
  UserEncryptionKeysStatus,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../data/shared/rustClient";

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

function encodeScope(scope: DeviceEncryptionKeyScope) {
  return {
    databaseId: scope.databaseId ?? undefined,
    rootFingerprint: scope.rootFingerprint ?? undefined,
    userId: scope.userId ?? undefined,
  };
}

function toProtoStatus(
  state: UserEncryptionKeysState,
): UserEncryptionKeysStatus {
  switch (state.status) {
    case "unhydrated":
      return UserEncryptionKeysStatus.UNHYDRATED;
    case "unenrolled":
      return UserEncryptionKeysStatus.UNENROLLED;
    case "enrolled":
      return UserEncryptionKeysStatus.ENROLLED;
    case "removed":
      return UserEncryptionKeysStatus.REMOVED;
    case "disposed":
      return UserEncryptionKeysStatus.DISPOSED;
  }
}

function toProtoEvent(
  event: UserEncryptionKeysEvent,
): UserEncryptionKeysEventKind {
  switch (event.type) {
    case "set_scope":
      return UserEncryptionKeysEventKind.SET_SCOPE;
    case "adopt_enrolled":
      return UserEncryptionKeysEventKind.ADOPT_ENROLLED;
    case "mark_unenrolled":
      return UserEncryptionKeysEventKind.MARK_UNENROLLED;
    case "mark_removed":
      return UserEncryptionKeysEventKind.MARK_REMOVED;
    case "dispose":
      return UserEncryptionKeysEventKind.DISPOSE;
  }
}

function resolveEnrolledKeys(
  useEventKeys: boolean,
  state: UserEncryptionKeysState,
  event: UserEncryptionKeysEvent,
): readonly Uint8Array[] {
  if (useEventKeys && event.type === "adopt_enrolled") {
    return event.keys.length > 0 ? [...event.keys] : EMPTY_SECRET_KEYS;
  }
  return state.status === "enrolled" ? state.keys : EMPTY_SECRET_KEYS;
}

function decodeUserEncryptionKeysState(
  status: UserEncryptionKeysStatus,
  nextScope: DeviceEncryptionKeyScope,
  useEventKeys: boolean,
  state: UserEncryptionKeysState,
  event: UserEncryptionKeysEvent,
): UserEncryptionKeysState {
  switch (status) {
    case UserEncryptionKeysStatus.DISPOSED:
      return { status: "disposed" };
    case UserEncryptionKeysStatus.UNHYDRATED:
      return {
        scope: isCompleteEncryptionScope(nextScope)
          ? nextScope
          : EMPTY_ENCRYPTION_SCOPE,
        status: "unhydrated",
      };
    case UserEncryptionKeysStatus.UNENROLLED:
      return { scope: nextScope, status: "unenrolled" };
    case UserEncryptionKeysStatus.REMOVED:
      return { scope: nextScope, status: "removed" };
    case UserEncryptionKeysStatus.ENROLLED:
      return {
        keys: resolveEnrolledKeys(useEventKeys, state, event),
        scope: nextScope,
        status: "enrolled",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected UserEncryptionKeysStatus: ${String(status)}`,
      );
  }
}

/**
 * Pure transition for the active install's unwrapped user-key-epoch secrets,
 * backed by `tearleads-client` (metadata-only; raw secret bytes stay in JS).
 */
export function transitionUserEncryptionKeys(
  state: UserEncryptionKeysState,
  event: UserEncryptionKeysEvent,
): UserEncryptionKeysState {
  const currentScope =
    state.status === "disposed" ? EMPTY_ENCRYPTION_SCOPE : state.scope;
  const eventScope =
    event.type === "dispose" ? EMPTY_ENCRYPTION_SCOPE : event.scope;
  const keysEqual =
    state.status === "enrolled" &&
    event.type === "adopt_enrolled" &&
    equalSecretKeyLists(state.keys, event.keys);
  const response = getRustSubsystemsClient().transitionUserEncryptionKeys({
    currentKeyCount: state.status === "enrolled" ? state.keys.length : 0,
    currentScope: encodeScope(currentScope),
    eventKeyCount: event.type === "adopt_enrolled" ? event.keys.length : 0,
    eventKind: toProtoEvent(event),
    eventScope: encodeScope(eventScope),
    keysEqual,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  const nextScope: DeviceEncryptionKeyScope = {
    databaseId: response.scope?.databaseId ?? null,
    rootFingerprint: response.scope?.rootFingerprint ?? null,
    userId: response.scope?.userId ?? null,
  };
  return decodeUserEncryptionKeysState(
    response.status,
    nextScope,
    response.useEventKeys,
    state,
    event,
  );
}
