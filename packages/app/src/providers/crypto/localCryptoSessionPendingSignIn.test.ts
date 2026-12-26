import { expect, test } from "bun:test";
import {
  createCryptoSessionPersistenceFixture,
  createPersistedCryptoSessionContext,
} from "../../../test/helpers/providers/cryptoSessionTestFixtures";
import { encryptLocalIdentityPayload } from "../identity/localIdentityPackageCrypto";
import {
  persistableCryptoSessionContext,
  persistCryptoSession,
  restorePersistedCryptoSession,
  restoreReloadCryptoSessionContext,
} from "./localCryptoSessionPersistence";

function persistenceFixture() {
  return createCryptoSessionPersistenceFixture({
    namespacePrefix: "session-pending-signin",
    signingFingerprint: "b".repeat(64),
  });
}

test("pendingInitialSignIn survives encrypted persistence alongside root acknowledgements", async () => {
  const { localPersistence, signingFingerprint } = await persistenceFixture();
  const context = createPersistedCryptoSessionContext({
    authToken: null,
    containerId: "root-1",
    isAuthenticated: false,
    pendingInitialSignIn: true,
    rootAcknowledgments: [
      {
        organizationId: "org-1",
        rootContainerId: "root-1",
        signingFingerprint,
        userId: "user-1",
      },
    ],
  });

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
  const writeRawAndRestore = async (overrides: Record<string, unknown>) => {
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
          twoFactorDeviceToken: null,
          userId: "user-1",
          version: 1,
          ...overrides,
        },
      }),
    );
    return restorePersistedCryptoSession({
      localPersistence,
      signingFingerprint,
    });
  };
  try {
    // Signed-out legacy record (explicit logout before this field existed).
    expect(
      await writeRawAndRestore({ twoFactorDeviceToken: "device-1" }),
    ).toEqual(
      createPersistedCryptoSessionContext({
        authToken: null,
        containerId: "root-1",
        isAuthenticated: false,
        rootAcknowledgments,
        twoFactorDeviceToken: "device-1",
      }),
    );

    // An authenticated record carrying a stale pendingInitialSignIn normalizes
    // to false rather than discarding the stored session.
    expect(
      await writeRawAndRestore({
        authToken: "token-1",
        isAuthenticated: true,
        pendingInitialSignIn: true,
      }),
    ).toMatchObject({
      authToken: "token-1",
      isAuthenticated: true,
      pendingInitialSignIn: false,
      rootAcknowledgments,
    });

    // A non-boolean pendingInitialSignIn is rejected as malformed.
    expect(
      await writeRawAndRestore({ pendingInitialSignIn: "yes" }),
    ).toBeNull();
  } finally {
    session.dispose();
  }
});

test("persistable and restore-reload helpers clear pendingInitialSignIn when invalid or restoring a backup", () => {
  const base = createPersistedCryptoSessionContext({
    authToken: null,
    containerId: "root-1",
    isAuthenticated: false,
    pendingInitialSignIn: true,
    twoFactorDeviceToken: "device-1",
  });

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
