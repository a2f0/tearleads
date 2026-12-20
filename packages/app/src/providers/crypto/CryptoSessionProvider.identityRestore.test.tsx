import { expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import type * as TearleadsProvider from "../sdk/TearleadsProvider";
import { CryptoSessionProvider } from "./CryptoSessionProvider";
import { mockProviderSurroundings } from "./cryptoSessionProvider.testFixtures";
import * as SessionPersistence from "./localCryptoSessionPersistence";

test("a persisted session cannot bind to an identity switched before React cleanup", async () => {
  const setContext = mock(() => undefined);
  let resolveRestore: (
    value: SessionPersistence.PersistedCryptoSessionContext | null,
  ) => void = () => {};
  const restored =
    new Promise<SessionPersistence.PersistedCryptoSessionContext | null>(
      (resolve) => {
        resolveRestore = resolve;
      },
    );
  const login = mock((_challengeHex?: string) => Promise.resolve(true));
  const logout = mock(() => undefined);
  const identity = {
    signingKeyPair: {} as object | null,
    signingFingerprint: "old-fingerprint",
  };

  const sessionSnapshot = {
    authToken: null,
    containerId: null,
    defaultOrganizationId: null,
    isAuthenticated: false,
    organizationId: null,
    pendingInitialSignIn: false,
    twoFactorDeviceToken: null,
    userId: null as string | null,
  };
  const tearleads = {
    identity,
    session: {
      get authToken() {
        return sessionSnapshot.authToken;
      },
      captureSignIn: () => () => true,
      bootstrapLocalRootContainer: () => Promise.resolve(),
      login,
      logout,
      setContainerId: () => undefined,
      setContext,
      setOrganizationId: () => undefined,
      setUserId: () => undefined,
      get snapshot() {
        return sessionSnapshot;
      },
      subscribe: (listener: () => void) => {
        void listener;
        return () => undefined;
      },
    },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>;
  const undo = mockProviderSurroundings({
    client: null,
    database: "idle",
    identity: { signingFingerprint: "old-fingerprint", signingKeyPair: {} },
    tearleads,
  });
  const spies = [
    spyOn(
      SessionPersistence,
      "useLocalCryptoSessionPersistence",
    ).mockReturnValue({} as SessionPersistence.LocalCryptoSessionPersistence),
    spyOn(SessionPersistence, "restorePersistedCryptoSession").mockReturnValue(
      restored,
    ),
    spyOn(
      SessionPersistence,
      "queueCryptoSessionPersistence",
    ).mockImplementation(async () => true),
  ];
  try {
    render(
      <CryptoSessionProvider>
        <span>session</span>
      </CryptoSessionProvider>,
    );
    await act(async () => {
      // The SDK has switched synchronously; React still exposes the previous
      // fingerprint and has not run the old effect's cleanup.
      identity.signingFingerprint = "new-fingerprint";
      resolveRestore({
        authToken: null,
        isAuthenticated: false,
        isRoot: false,
        pendingInitialSignIn: false,
        rootAcknowledgments: [],
        twoFactorDeviceToken: null,
        userId: "old-user",
        organizationId: "old-org",
        defaultOrganizationId: "old-org",
        containerId: "old-root",
      });
      await restored;
    });
    expect(setContext).not.toHaveBeenCalled();
  } finally {
    cleanup();
    for (const spy of spies) spy.mockRestore();
    for (const undoOne of undo) undoOne();
  }
});
