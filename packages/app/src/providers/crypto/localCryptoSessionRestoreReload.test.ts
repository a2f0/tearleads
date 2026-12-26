import { expect, test } from "bun:test";
import {
  createIdentityRuntimeShell,
  createPersistedReloadSessionFixture,
} from "../../../test/helpers/providers/cryptoSessionTestFixtures";
import {
  discardCryptoSessionForReload,
  queueCryptoSessionPersistence,
  restorePersistedCryptoSession,
  restoreReloadCryptoSessionContext,
} from "./localCryptoSessionPersistence";

// A backup restore reloads into a signed-out session that pins no root, but
// keeps the identity's root acknowledgements (#2365 finding 24).

function persistedSessionFixture() {
  return createPersistedReloadSessionFixture({
    namespacePrefix: "restore-reload",
    signingFingerprint: "f".repeat(64),
    twoFactorDeviceToken: "device-1",
  });
}

test("a restore reload signs out and unpins the root but keeps acknowledgements", async () => {
  const { context, localPersistence, signingFingerprint } =
    await persistedSessionFixture();

  expect(
    await queueCryptoSessionPersistence({
      context: restoreReloadCryptoSessionContext(context),
      final: true,
      localPersistence,
      signingFingerprint,
    }),
  ).toBe(true);
  // Nothing queued after the final write replaces it before the reload.
  expect(
    await queueCryptoSessionPersistence({
      context,
      localPersistence,
      signingFingerprint,
    }),
  ).toBe(false);

  const restored = await restorePersistedCryptoSession({
    localPersistence,
    signingFingerprint,
  });
  expect(restored).toEqual({
    authToken: null,
    containerId: null,
    defaultOrganizationId: null,
    isAuthenticated: false,
    isRoot: false,
    organizationId: null,
    pendingInitialSignIn: false,
    rootAcknowledgments: context.rootAcknowledgments,
    // The device stays remembered for the same identity after the reload.
    twoFactorDeviceToken: "device-1",
    userId: "user-1",
  });
  if (!restored) throw new Error("expected the restore-reload record");

  // The stored root survives, and no folder named meanwhile takes its place.
  const sdk = await createIdentityRuntimeShell(signingFingerprint);
  try {
    sdk.session.setContext(restored);
    sdk.session.setContext({
      containerId: "forged-listed-root",
      organizationId: "org-1",
    });
    expect(sdk.session.snapshot.rootAcknowledgments).toEqual(
      context.rootAcknowledgments,
    );
    expect(sdk.runtime.input().auth.rootContainerId).toBeNull();
  } finally {
    sdk.dispose();
  }
});

test("a failed rewrite drops the record rather than pin the old root", async () => {
  const { context, localPersistence, signingFingerprint, values } =
    await persistedSessionFixture();

  discardCryptoSessionForReload(localPersistence);

  expect(values.has(localPersistence.storageKey)).toBe(false);
  expect(
    await queueCryptoSessionPersistence({
      context,
      localPersistence,
      signingFingerprint,
    }),
  ).toBe(false);
  expect(values.has(localPersistence.storageKey)).toBe(false);
});
