import type {
  LocalKeyring,
  LocalKeyringScope,
  SessionSnapshot,
} from "@tearleads/client-sdk";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { useMemo } from "react";
import { getLocalStorage } from "../../utils/storedPreference";
import {
  decryptLocalIdentityPayload,
  encryptLocalIdentityPayload,
} from "../identity/localIdentityPackageCrypto";
import { createHostLocalKeyring } from "../local-keyring/localKeyringLockSupport";
import { localIdentityScope } from "../local-keyring/localKeyringScopes";
import { parsePersistedSessionRoots } from "./persistedSessionRoots";

const LOCAL_CRYPTO_SESSION_FORMAT = "tearleads.app.crypto-session";
const LOCAL_CRYPTO_SESSION_STORAGE_PREFIX = "tearleads.local-session:";

interface CryptoSessionWriteState {
  generation: number;
  /** A restore reload wrote this key's final record for the page. */
  sealed: boolean;
  tail: Promise<void>;
}

const cryptoSessionWrites = new Map<string, CryptoSessionWriteState>();

type LocalCryptoSessionStorage = Pick<
  Storage,
  "getItem" | "removeItem" | "setItem"
>;

export interface PersistedCryptoSessionContext {
  readonly rootAcknowledgments: SessionSnapshot["rootAcknowledgments"];
  readonly authToken: string | null;
  readonly containerId: string | null;
  readonly defaultOrganizationId: string | null;
  readonly isAuthenticated: boolean;
  /** Platform-operator flag reported at login; the API enforces root access. */
  readonly isRoot: boolean;
  readonly organizationId: string | null;
  /** True between registration and the account's first completed sign-in. */
  readonly pendingInitialSignIn: boolean;
  /** This device's remembered second factor, kept across sign-outs. */
  readonly twoFactorDeviceToken: string | null;
  readonly userId: string | null;
}

/**
 * The record a backup restore leaves before reloading (#2365 finding 24). The
 * restored database must re-derive its root, so the session is signed out and
 * pins no container, but the identity's root acknowledgements stay: a restore
 * is no reason to accept a different root for an organization this identity
 * already acknowledged.
 */
export function restoreReloadCryptoSessionContext(
  context: PersistedCryptoSessionContext,
): PersistedCryptoSessionContext {
  return {
    authToken: null,
    containerId: null,
    defaultOrganizationId: null,
    isAuthenticated: false,
    isRoot: false,
    organizationId: null,
    pendingInitialSignIn: false,
    rootAcknowledgments: context.rootAcknowledgments,
    twoFactorDeviceToken: context.twoFactorDeviceToken,
    userId: context.userId,
  };
}

function normalizedPendingInitialSignIn(
  isAuthenticated: boolean,
  userId: string | null,
  pendingInitialSignIn: unknown,
): boolean {
  return !isAuthenticated && userId !== null && pendingInitialSignIn === true;
}

/**
 * The context a persistence path may durably record for a signing identity.
 * A `userId` the SDK session holds without the server having acknowledged it
 * for the active fingerprint (a local `setUserId`) is never persisted: a later
 * restore replays the record through the session's fingerprint binding as if
 * the server had confirmed it, and would then refuse a legitimate login with
 * `object_mismatch`. Every persistence path must go through this filter.
 */
export function persistableCryptoSessionContext(
  snapshot: PersistedCryptoSessionContext,
  userIdAcknowledged: boolean,
): PersistedCryptoSessionContext {
  const userId = userIdAcknowledged ? snapshot.userId : null;
  return {
    authToken: snapshot.authToken,
    containerId: snapshot.containerId,
    defaultOrganizationId: snapshot.defaultOrganizationId,
    isAuthenticated: snapshot.isAuthenticated,
    isRoot: snapshot.isRoot,
    organizationId: snapshot.organizationId,
    pendingInitialSignIn: normalizedPendingInitialSignIn(
      snapshot.isAuthenticated,
      userId,
      snapshot.pendingInitialSignIn,
    ),
    rootAcknowledgments: snapshot.rootAcknowledgments,
    twoFactorDeviceToken: snapshot.twoFactorDeviceToken,
    userId,
  };
}

interface PersistedCryptoSessionEnvelope extends PersistedCryptoSessionContext {
  readonly format: typeof LOCAL_CRYPTO_SESSION_FORMAT;
  readonly signingFingerprint: string;
  readonly storedAt: string;
  readonly version: 1;
}

export interface LocalCryptoSessionPersistence {
  readonly keyring: LocalKeyring;
  readonly scope: LocalKeyringScope;
  readonly storage: LocalCryptoSessionStorage;
  readonly storageKey: string;
}

export function localCryptoSessionStorageKey(
  namespace: string,
  signingFingerprint: string,
): string {
  return `${LOCAL_CRYPTO_SESSION_STORAGE_PREFIX}${namespace}:${signingFingerprint}`;
}

function readNullableString(
  value: object,
  property: string,
): string | null | undefined {
  const propertyValue = Reflect.get(value, property);
  return typeof propertyValue === "string" || propertyValue === null
    ? propertyValue
    : undefined;
}

type PersistedSessionStrings = Pick<
  PersistedCryptoSessionContext,
  | "authToken"
  | "containerId"
  | "defaultOrganizationId"
  | "organizationId"
  | "twoFactorDeviceToken"
  | "userId"
>;

/** The record's nullable strings, or null when any is missing or malformed. */
function readPersistedSessionStrings(
  value: object,
): PersistedSessionStrings | null {
  const authToken = readNullableString(value, "authToken");
  const containerId = readNullableString(value, "containerId");
  const defaultOrganizationId = readNullableString(
    value,
    "defaultOrganizationId",
  );
  const organizationId = readNullableString(value, "organizationId");
  const twoFactorDeviceToken = readNullableString(
    value,
    "twoFactorDeviceToken",
  );
  const userId = readNullableString(value, "userId");
  if (
    authToken === undefined ||
    containerId === undefined ||
    defaultOrganizationId === undefined ||
    organizationId === undefined ||
    twoFactorDeviceToken === undefined ||
    userId === undefined
  ) {
    return null;
  }
  return {
    authToken,
    containerId,
    defaultOrganizationId,
    organizationId,
    twoFactorDeviceToken,
    userId,
  };
}

function parsePersistedCryptoSession(
  value: unknown,
): PersistedCryptoSessionEnvelope | null {
  if (!isPlainObject(value)) {
    return null;
  }

  const isAuthenticated = Reflect.get(value, "isAuthenticated");
  const signingFingerprint = Reflect.get(value, "signingFingerprint");
  const storedAt = Reflect.get(value, "storedAt");
  if (
    Reflect.get(value, "format") !== LOCAL_CRYPTO_SESSION_FORMAT ||
    Reflect.get(value, "version") !== 1 ||
    typeof signingFingerprint !== "string" ||
    typeof storedAt !== "string" ||
    typeof isAuthenticated !== "boolean"
  ) {
    return null;
  }

  const strings = readPersistedSessionStrings(value);
  if (!strings) return null;
  const rootAcknowledgments = parsePersistedSessionRoots(
    Reflect.get(value, "rootAcknowledgments"),
    signingFingerprint,
    strings.userId,
  );
  if (!rootAcknowledgments) return null;
  const isRoot = Reflect.get(value, "isRoot");
  if (typeof isRoot !== "boolean") {
    return null;
  }
  // Older v1 records predate `pendingInitialSignIn`; treat absence as false so
  // existing logged-in and logged-out sessions keep their stored context.
  const rawPendingInitialSignIn = Reflect.get(value, "pendingInitialSignIn");
  if (
    rawPendingInitialSignIn !== undefined &&
    typeof rawPendingInitialSignIn !== "boolean"
  ) {
    return null;
  }
  // Every authenticated session carries its identity's default organization;
  // system/Contacts bootstrap keys on it, so restoring an authenticated
  // session without one would leave bootstrap waiting forever. Fail closed —
  // discarding the stored session just forces a fresh sign-in.
  if (isAuthenticated && strings.defaultOrganizationId === null) {
    return null;
  }
  const pendingInitialSignIn = normalizedPendingInitialSignIn(
    isAuthenticated,
    strings.userId,
    rawPendingInitialSignIn,
  );

  return {
    ...strings,
    rootAcknowledgments,
    format: LOCAL_CRYPTO_SESSION_FORMAT,
    isAuthenticated,
    isRoot,
    pendingInitialSignIn,
    signingFingerprint,
    storedAt,
    version: 1,
  };
}

export function useLocalCryptoSessionPersistence(input: {
  readonly createLocalKeyring: (() => LocalKeyring) | undefined;
  readonly namespace: string | null;
  readonly signingFingerprint: string | null;
}): LocalCryptoSessionPersistence | null {
  const localStorage = useMemo(
    () =>
      input.namespace && input.signingFingerprint ? getLocalStorage() : null,
    [input.namespace, input.signingFingerprint],
  );
  const keyring = useMemo(
    () =>
      input.namespace && input.signingFingerprint
        ? createHostLocalKeyring({
            createLocalKeyring: input.createLocalKeyring,
            storage: localStorage,
          })
        : null,
    [
      input.createLocalKeyring,
      input.namespace,
      input.signingFingerprint,
      localStorage,
    ],
  );

  return useMemo(() => {
    if (
      !input.namespace ||
      !input.signingFingerprint ||
      !keyring ||
      !localStorage
    ) {
      return null;
    }

    return {
      keyring,
      scope: localIdentityScope(input.namespace),
      storage: localStorage,
      storageKey: localCryptoSessionStorageKey(
        input.namespace,
        input.signingFingerprint,
      ),
    };
  }, [input.namespace, input.signingFingerprint, keyring, localStorage]);
}

export async function restorePersistedCryptoSession(input: {
  readonly isCurrent?: () => boolean;
  readonly localPersistence: LocalCryptoSessionPersistence;
  readonly signingFingerprint: string;
}): Promise<PersistedCryptoSessionContext | null> {
  const { storage, storageKey } = input.localPersistence;
  const serializedEnvelope = storage.getItem(storageKey);
  if (!serializedEnvelope) {
    return null;
  }

  const ownsEnvelope = () =>
    (input.isCurrent?.() ?? true) &&
    storage.getItem(storageKey) === serializedEnvelope;
  const session = await input.localPersistence.keyring.loadSession(
    input.localPersistence.scope,
  );
  if (!session) {
    return null;
  }

  try {
    let payload: unknown;
    try {
      payload = await decryptLocalIdentityPayload({
        identityPersistenceKey: session.identityPersistenceKey,
        serializedEnvelope,
      });
    } catch {
      if (ownsEnvelope()) storage.removeItem(storageKey);
      return null;
    }

    if (!ownsEnvelope()) return null;
    const persistedSession = parsePersistedCryptoSession(payload);
    if (
      !persistedSession ||
      persistedSession.signingFingerprint !== input.signingFingerprint
    ) {
      storage.removeItem(storageKey);
      return null;
    }

    const isAuthenticated =
      persistedSession.isAuthenticated && persistedSession.authToken !== null;
    return {
      rootAcknowledgments: persistedSession.rootAcknowledgments,
      authToken: persistedSession.authToken,
      containerId: persistedSession.containerId,
      defaultOrganizationId: persistedSession.defaultOrganizationId,
      isAuthenticated,
      isRoot: persistedSession.isRoot,
      organizationId: persistedSession.organizationId,
      pendingInitialSignIn: normalizedPendingInitialSignIn(
        isAuthenticated,
        persistedSession.userId,
        persistedSession.pendingInitialSignIn,
      ),
      twoFactorDeviceToken: persistedSession.twoFactorDeviceToken,
      userId: persistedSession.userId,
    };
  } finally {
    session.dispose();
  }
}

export async function persistCryptoSession(input: {
  readonly context: PersistedCryptoSessionContext;
  readonly localPersistence: LocalCryptoSessionPersistence;
  readonly signingFingerprint: string;
}): Promise<boolean> {
  const session = await input.localPersistence.keyring.loadSession(
    input.localPersistence.scope,
  );
  if (!session) {
    return false;
  }

  try {
    const serializedEnvelope = await encryptLocalIdentityPayload({
      identityPersistenceKey: session.identityPersistenceKey,
      payload: {
        ...input.context,
        format: LOCAL_CRYPTO_SESSION_FORMAT,
        signingFingerprint: input.signingFingerprint,
        storedAt: new Date().toISOString(),
        version: 1,
      } satisfies PersistedCryptoSessionEnvelope,
    });
    input.localPersistence.storage.setItem(
      input.localPersistence.storageKey,
      serializedEnvelope,
    );
    return true;
  } finally {
    session.dispose();
  }
}

function cryptoSessionWriteState(storageKey: string): CryptoSessionWriteState {
  const existing = cryptoSessionWrites.get(storageKey);
  if (existing) {
    return existing;
  }
  const created = { generation: 0, sealed: false, tail: Promise.resolve() };
  cryptoSessionWrites.set(storageKey, created);
  return created;
}

/** Serialize writes so an identity transition can durably flush its session. */
export function queueCryptoSessionPersistence(
  input: Parameters<typeof persistCryptoSession>[0] & {
    /** Seal the key after this write, so nothing replaces it before reload. */
    readonly final?: boolean | undefined;
  },
): Promise<boolean> {
  const state = cryptoSessionWriteState(input.localPersistence.storageKey);
  const generation = state.generation;
  const operation = state.tail.then(async () => {
    if (state.generation !== generation || state.sealed) {
      return false;
    }
    if (input.final) state.sealed = true;
    const persisted = await persistCryptoSession(input);
    if (state.generation !== generation) {
      input.localPersistence.storage.removeItem(
        input.localPersistence.storageKey,
      );
      return false;
    }
    return persisted;
  });
  state.tail = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

function clearPersistedCryptoSession(
  storage: LocalCryptoSessionStorage,
  storageKey: string,
): void {
  cryptoSessionWriteState(storageKey).generation += 1;
  storage.removeItem(storageKey);
}

/** Removes a session record and seals its key until the page reloads. */
export function discardCryptoSessionForReload(
  localPersistence: LocalCryptoSessionPersistence,
): void {
  cryptoSessionWriteState(localPersistence.storageKey).sealed = true;
  clearPersistedCryptoSession(
    localPersistence.storage,
    localPersistence.storageKey,
  );
}

export function clearPersistedCryptoSessionForIdentity(input: {
  readonly namespace: string | null;
  readonly signingFingerprint: string;
}): void {
  if (!input.namespace) {
    return;
  }
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }
  clearPersistedCryptoSession(
    storage,
    localCryptoSessionStorageKey(input.namespace, input.signingFingerprint),
  );
}
