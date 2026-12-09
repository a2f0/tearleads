import { expect, test } from "bun:test";
import { createSharedMemoryLocalKeyringFactory } from "../../../test/helpers/sharedMemoryLocalKeyring";
import { encryptLocalIdentityPayload } from "../identity/localIdentityPackageCrypto";
import { localIdentityScope } from "../local-keyring/localKeyringScopes";
import {
  type LocalCryptoSessionPersistence,
  localCryptoSessionStorageKey,
  persistableCryptoSessionContext,
  persistCryptoSession,
  restorePersistedCryptoSession,
  restoreReloadCryptoSessionContext,
} from "./localCryptoSessionPersistence";

async function persistenceFixture() {
  const namespace = `session-pending-signin-${crypto.randomUUID()}`;
  const signingFingerprint = "b".repeat(64);
  const keyring = createSharedMemoryLocalKeyringFactory()();
  const scope = localIdentityScope(namespace);
  (await keyring.getOrCreateSession(scope)).dispose();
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
  return { keyring, localPersistence, scope, signingFingerprint, values };
}

test("pendingInitialSignIn survives encrypted persistence alongside root acknowledgements", async () => {
  const { localPersistence, signingFingerprint } = await persistenceFixture();
  const context = {
    authToken: null,
    containerId: "root-1",
    defaultOrganizationId: "org-1",
    isAuthenticated: false,
    isRoot: false,
    organizationId: "org-1",
    pendingInitialSignIn: true,
    rootAcknowledgments: [
      {
        organizationId: "org-1",
        rootContainerId: "root-1",
        signingFingerprint,
        userId: "user-1",
      },
    ],
    twoFactorDeviceToken: null,
    userId: "user-1",
  };

  expect(
    await persistCryptoSession({
      context,
      localPersistence,
      signingFingerprint,
    }),
  ).toBe(true);
  expect(
    await restorePersistedCryptoSession({
      localPersistence,
      signingFingerprint,
    }),
  ).toEqual(context);
});

test("legacy v1 session records without pendingInitialSignIn restore cleanly as false", async () => {
  const { keyring, localPersistence, scope, signingFingerprint, values } =
    await persistenceFixture();
  const session = await keyring.loadSession(scope);
  if (!session) throw new Error("expected keyring session");
  const rootAcknowledgments = [
    {
      organizationId: "org-1",
      rootContainerId: "root-1",
      signingFingerprint,
      userId: "user-1",
    },
  ];
  try {
    // Signed-out legacy record (explicit logout before this field existed).
    values.set(
      localPersistence.storageKey,
      await encryptLocalIdentityPayload({
        identityPersistenceKey: session.identityPersistenceKey,
        payload: {
          authToken: null,
          containerId: "root-1",
          defaultOrganizationId: "org-1",
          format: "tearleads.app.crypto-session",
          isAuthenticated: false,
          isRoot: false,
          organizationId: "org-1",
          rootAcknowledgments,
          signingFingerprint,
          storedAt: new Date().toISOString(),
          twoFactorDeviceToken: "device-1",
          userId: "user-1",
          version: 1,
        },
      }),
    );
    expect(
      await restorePersistedCryptoSession({
        localPersistence,
        signingFingerprint,
      }),
    ).toEqual({
      authToken: null,
      containerId: "root-1",
      defaultOrganizationId: "org-1",
      isAuthenticated: false,
      isRoot: false,
      organizationId: "org-1",
      pendingInitialSignIn: false,
      rootAcknowledgments,
      twoFactorDeviceToken: "device-1",
      userId: "user-1",
    });

    // An authenticated record carrying a stale pendingInitialSignIn normalizes
    // to false rather than discarding the stored session.
    values.set(
      localPersistence.storageKey,
      await encryptLocalIdentityPayload({
        identityPersistenceKey: session.identityPersistenceKey,
        payload: {
          authToken: "token-1",
          containerId: "root-1",
          defaultOrganizationId: "org-1",
          format: "tearleads.app.crypto-session",
          isAuthenticated: true,
          isRoot: false,
          organizationId: "org-1",
          pendingInitialSignIn: true,
          rootAcknowledgments,
          signingFingerprint,
          storedAt: new Date().toISOString(),
          twoFactorDeviceToken: null,
          userId: "user-1",
          version: 1,
        },
      }),
    );
    expect(
      await restorePersistedCryptoSession({
        localPersistence,
        signingFingerprint,
      }),
    ).toMatchObject({
      authToken: "token-1",
      isAuthenticated: true,
      pendingInitialSignIn: false,
      rootAcknowledgments,
    });

    // A non-boolean pendingInitialSignIn is rejected as malformed.
    values.set(
      localPersistence.storageKey,
      await encryptLocalIdentityPayload({
        identityPersistenceKey: session.identityPersistenceKey,
        payload: {
          authToken: null,
          containerId: "root-1",
          defaultOrganizationId: "org-1",
          format: "tearleads.app.crypto-session",
          isAuthenticated: false,
          isRoot: false,
          organizationId: "org-1",
          pendingInitialSignIn: "yes",
          rootAcknowledgments,
          signingFingerprint,
          storedAt: new Date().toISOString(),
          twoFactorDeviceToken: null,
          userId: "user-1",
          version: 1,
        },
      }),
    );
    expect(
      await restorePersistedCryptoSession({
        localPersistence,
        signingFingerprint,
      }),
    ).toBeNull();
  } finally {
    session.dispose();
  }
});

test("persistable and restore-reload helpers clear pendingInitialSignIn when invalid or restoring a backup", () => {
  const base = {
    authToken: null,
    containerId: "root-1",
    defaultOrganizationId: "org-1",
    isAuthenticated: false,
    isRoot: false,
    organizationId: "org-1",
    pendingInitialSignIn: true,
    rootAcknowledgments: [],
    twoFactorDeviceToken: "device-1",
    userId: "user-1",
  };

  expect(persistableCryptoSessionContext(base, false)).toMatchObject({
    pendingInitialSignIn: false,
    userId: null,
  });
  expect(persistableCryptoSessionContext(base, true)).toMatchObject({
    pendingInitialSignIn: true,
    userId: "user-1",
  });
  expect(
    persistableCryptoSessionContext(
      { ...base, authToken: "tok", isAuthenticated: true },
      true,
    ).pendingInitialSignIn,
  ).toBe(false);
  expect(restoreReloadCryptoSessionContext(base)).toMatchObject({
    isAuthenticated: false,
    pendingInitialSignIn: false,
    twoFactorDeviceToken: "device-1",
    userId: "user-1",
  });
});
