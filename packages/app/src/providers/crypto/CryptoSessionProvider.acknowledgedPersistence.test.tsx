import { expect, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import * as DatabaseProvider from "../db/DatabaseProvider";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as LocalKeyringLockProvider from "../local-keyring/LocalKeyringLockProvider";
import * as LogProvider from "../logging/LogProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { CryptoSessionProvider } from "./CryptoSessionProvider";
import * as SessionPersistence from "./localCryptoSessionPersistence";

type IdentityContext = ReturnType<typeof IdentityProvider.useIdentity>;

const STORED_IDENTITIES: IdentityContext["localIdentities"] = [
  { addedAt: "", signingFingerprint: "fingerprint" },
];

/**
 * The provider over a signed-in SDK session, with persistence recorded
 * instead of written. `localIdentities` is what this device has stored.
 */
function mockSignedInProvider(localIdentities = STORED_IDENTITIES) {
  const sessionListeners = new Set<() => void>();
  const current = () => true;
  const session = {
    captureSignIn: () => current,
    bootstrapLocalRootContainer: () => Promise.resolve(),
    login: () => Promise.resolve(true),
    logout: () => undefined,
    setContainerId: () => undefined,
    setContext: () => undefined,
    setOrganizationId: () => undefined,
    setUserId: () => undefined,
    snapshot: {
      authToken: "token-1",
      containerId: "root-1",
      defaultOrganizationId: "org-1",
      isAuthenticated: true,
      isRoot: false,
      organizationId: "org-1",
      pendingInitialSignIn: false,
      rootAcknowledgments: [],
      userId: "locally-chosen-user",
    },
    subscribe: (listener: () => void) => {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    userIdAcknowledged: false,
  };
  const tearleads = {
    identity: { signingFingerprint: "fingerprint", signingKeyPair: {} },
    session,
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>;
  const persisted: Array<string | null> = [];
  const identity = spyOn(IdentityProvider, "useIdentity");
  const useLocalIdentities = (identities: typeof localIdentities) =>
    identity.mockReturnValue({
      localIdentities: identities,
      signingFingerprint: "fingerprint",
      signingKeyPair: {},
    } as IdentityContext);
  useLocalIdentities(localIdentities);
  const spies = [
    identity,
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(tearleads),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    }),
    spyOn(AppHostConfigProvider, "useAppHostConfig").mockReturnValue(
      {} as ReturnType<typeof AppHostConfigProvider.useAppHostConfig>,
    ),
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      client: null,
      ensureIdentityReady: () => Promise.resolve(),
      status: "idle",
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(LocalKeyringLockProvider, "useLocalKeyringLock").mockReturnValue({
      createLocalKeyring: undefined,
      isLocked: true,
    } as ReturnType<typeof LocalKeyringLockProvider.useLocalKeyringLock>),
    spyOn(
      SessionPersistence,
      "useLocalCryptoSessionPersistence",
    ).mockReturnValue({} as SessionPersistence.LocalCryptoSessionPersistence),
    spyOn(
      SessionPersistence,
      "restorePersistedCryptoSession",
    ).mockResolvedValue(null),
    spyOn(
      SessionPersistence,
      "queueCryptoSessionPersistence",
    ).mockImplementation(async ({ context }) => {
      persisted.push(context.userId);
      return true;
    }),
  ];
  // A fresh element each time, so a rerender reads the mocks again.
  const provider = () => (
    <CryptoSessionProvider>
      <span>session</span>
    </CryptoSessionProvider>
  );
  return {
    notifySession: () => {
      for (const listener of sessionListeners) listener();
    },
    persisted,
    provider,
    restore: () => {
      cleanup();
      for (const spy of spies) spy.mockRestore();
    },
    session,
    useLocalIdentities,
  };
}

test("only a server-acknowledged user ID is persisted with the crypto session", async () => {
  const { notifySession, persisted, provider, restore, session } =
    mockSignedInProvider();
  try {
    render(provider());
    await act(async () => {});
    // A user ID the server never acknowledged for this identity (setUserId)
    // is persisted as absent, not as this identity's account.
    expect(persisted).toEqual([null]);

    await act(async () => {
      session.userIdAcknowledged = true;
      notifySession();
    });
    expect(persisted).toEqual([null, "locally-chosen-user"]);
  } finally {
    restore();
  }
});

test("a session signed in before its identity is stored is persisted once the identity is", async () => {
  // Pairing and recovery sign in first and store the identity afterwards.
  const { persisted, provider, restore, session, useLocalIdentities } =
    mockSignedInProvider([]);
  session.userIdAcknowledged = true;
  try {
    const view = render(provider());
    await act(async () => {});
    expect(persisted).toEqual([]);

    // Another identity's record is not this one's.
    useLocalIdentities([{ addedAt: "", signingFingerprint: "other" }]);
    view.rerender(provider());
    await act(async () => {});
    expect(persisted).toEqual([]);

    useLocalIdentities(STORED_IDENTITIES);
    view.rerender(provider());
    await act(async () => {});
    expect(persisted).toEqual(["locally-chosen-user"]);
  } finally {
    restore();
  }
});
