import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createSharedMemoryLocalKeyringFactory } from "../../../test/helpers/sharedMemoryLocalKeyring";
import { localIdentityScope } from "../local-keyring/localKeyringScopes";
import {
  type LocalCryptoSessionPersistence,
  localCryptoSessionStorageKey,
  restorePersistedCryptoSession,
} from "./localCryptoSessionPersistence";
import {
  type PersistableCryptoSessionState,
  usePersistCryptoSession,
} from "./usePersistCryptoSession";

afterEach(cleanup);

const signingFingerprint = "e".repeat(64);

// The session pairing commits: authenticated, before the identity is stored.
const PAIRED_SESSION: PersistableCryptoSessionState = {
  authToken: "paired-token",
  containerId: "root-1",
  defaultOrganizationId: "org-1",
  isAuthenticated: true,
  isRoot: false,
  organizationId: "org-1",
  pendingInitialSignIn: false,
  rootAcknowledgments: [],
  twoFactorDeviceToken: null,
  userId: "user-1",
  userIdAcknowledged: true,
};

function persistenceFixture() {
  const namespace = `persist-session-${crypto.randomUUID()}`;
  const keyring = createSharedMemoryLocalKeyringFactory()();
  const scope = localIdentityScope(namespace);
  const values = new Map<string, string>();
  const localPersistence: LocalCryptoSessionPersistence = {
    keyring,
    scope,
    storage: {
      getItem: (key) => values.get(key) ?? null,
      removeItem: (key) => {
        values.delete(key);
      },
      setItem: (key, value) => {
        values.set(key, value);
      },
    },
    storageKey: localCryptoSessionStorageKey(namespace, signingFingerprint),
  };
  return {
    localPersistence,
    /** What storing the identity does: creates the scope's keyring session. */
    storeIdentity: async () => {
      (await keyring.getOrCreateSession(scope)).dispose();
    },
    stored: () =>
      restorePersistedCryptoSession({ localPersistence, signingFingerprint }),
    values,
  };
}

test("a session committed before its identity is stored is persisted once the identity is", async () => {
  const { localPersistence, storeIdentity, stored, values } =
    persistenceFixture();
  const errors: unknown[] = [];
  // Stable across renders, as the app's is: only the identity being stored
  // may ask for the write again.
  const logError = (_message: string, error: unknown) => {
    errors.push(error);
  };
  const view = renderHook(
    ({ identityStored }: { identityStored: boolean }) =>
      usePersistCryptoSession({
        checkedFingerprint: signingFingerprint,
        identityStored,
        localPersistence,
        logError,
        sessionState: PAIRED_SESSION,
        signingFingerprint,
      }),
    { initialProps: { identityStored: false } },
  );

  // Pairing signs in first: there is no keyring session to seal a record
  // under yet, and the session does not change again afterwards.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(values.size).toBe(0);

  await storeIdentity();
  view.rerender({ identityStored: true });
  await waitFor(() => expect(values.size).toBe(1));
  expect(await stored()).toMatchObject({
    authToken: "paired-token",
    isAuthenticated: true,
    userId: "user-1",
  });
  expect(errors).toEqual([]);
});

test("a stored identity's session is persisted as it changes", async () => {
  const { localPersistence, storeIdentity, stored } = persistenceFixture();
  await storeIdentity();
  const logError = () => undefined;
  const view = renderHook(
    ({ sessionState }: { sessionState: PersistableCryptoSessionState }) =>
      usePersistCryptoSession({
        checkedFingerprint: signingFingerprint,
        identityStored: true,
        localPersistence,
        logError,
        sessionState,
        signingFingerprint,
      }),
    { initialProps: { sessionState: PAIRED_SESSION } },
  );
  await waitFor(async () =>
    expect(await stored()).toMatchObject({ authToken: "paired-token" }),
  );

  view.rerender({
    sessionState: {
      ...PAIRED_SESSION,
      authToken: null,
      isAuthenticated: false,
    },
  });
  await waitFor(async () =>
    expect(await stored()).toMatchObject({
      authToken: null,
      isAuthenticated: false,
      userId: "user-1",
    }),
  );
});
