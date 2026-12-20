import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  type EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { act, cleanup, render } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as DatabaseProvider from "../db/DatabaseProvider";
import * as EngineProvider from "../engine/EngineProvider";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as LocalKeyringLockProvider from "../local-keyring/LocalKeyringLockProvider";
import * as LogProvider from "../logging/LogProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { CryptoSessionProvider } from "./CryptoSessionProvider";
import * as SessionPersistence from "./localCryptoSessionPersistence";

type StoredSession = Awaited<
  ReturnType<typeof SessionPersistence.restorePersistedCryptoSession>
>;

const FINGERPRINT = "fingerprint";
const restores: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restores.splice(0)) restore();
});

/**
 * Mounts the provider over an engine that holds the roots of two organizations
 * of this user, so it cannot name one before it knows which is selected. The
 * test decides when the stored session has been read.
 */
async function mountWhileRestoring() {
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  let localRoots = 0;
  const { client } = createFakeEngineClient({
    async dispatch(command) {
      if (command.method === "getOrganizationRoot") {
        const { organizationId } = command.input;
        return {
          kind: "organizationRoot",
          root: {
            localRootContainerId: null,
            rootContainerId: organizationId
              ? `root-of-${organizationId}`
              : null,
          },
        } as EngineClientCommandResult;
      }
      if (command.method === "bootstrapLocalRootContainer") {
        localRoots += 1;
        return {
          kind: "localRootBootstrapped",
          result: { containerId: "local-root", created: true },
        } as EngineClientCommandResult;
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  });
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
    identity: { signingFingerprint: FINGERPRINT, signingKeyPair },
  });
  restores.push(() => tearleads.dispose());
  let finishRestore: (session: StoredSession) => void = () => undefined;
  const stored = new Promise<StoredSession>((resolve) => {
    finishRestore = resolve;
  });
  const quiet = { log: () => undefined, logError: () => undefined };
  const spies = [
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(tearleads),
    spyOn(LogProvider, "useLog").mockReturnValue(quiet),
    spyOn(AppHostConfigProvider, "useAppHostConfig").mockReturnValue({
      apiBaseUrl: "https://api.example.test",
    } as ReturnType<typeof AppHostConfigProvider.useAppHostConfig>),
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      client: {},
      ensureIdentityReady: () => Promise.resolve(),
      status: "ready",
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(EngineProvider, "useOptionalEngineHost").mockReturnValue({
      getHostSnapshot: () => null,
      lifecycleSnapshot: { hasLifecycleOwner: false },
      state: { client, status: "ready" },
    } as unknown as EngineProvider.EngineHostContextValue),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      localIdentities: [{ addedAt: "", signingFingerprint: FINGERPRINT }],
      signingFingerprint: FINGERPRINT,
      signingKeyPair,
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(LocalKeyringLockProvider, "useLocalKeyringLock").mockReturnValue({
      createLocalKeyring: undefined,
      isLocked: true,
    } as ReturnType<typeof LocalKeyringLockProvider.useLocalKeyringLock>),
    spyOn(
      SessionPersistence,
      "useLocalCryptoSessionPersistence",
    ).mockReturnValue({} as SessionPersistence.LocalCryptoSessionPersistence),
    spyOn(SessionPersistence, "restorePersistedCryptoSession").mockReturnValue(
      stored,
    ),
    spyOn(
      SessionPersistence,
      "queueCryptoSessionPersistence",
    ).mockResolvedValue(true),
  ];
  for (const spy of spies) restores.push(() => spy.mockRestore());
  const settle = () => act(async () => void (await Bun.sleep(0)));
  render(<CryptoSessionProvider>{null}</CryptoSessionProvider>);
  await settle();
  return {
    localRoots: () => localRoots,
    async restore(session: StoredSession) {
      finishRestore(session);
      await settle();
      await settle();
    },
    tearleads,
  };
}

test("a start makes no local root before the stored session is read", async () => {
  const app = await mountWhileRestoring();
  expect(app.localRoots()).toBe(0);

  await app.restore({
    authToken: "token",
    defaultOrganizationId: "org-1",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: "alice",
  } as StoredSession);
  expect(app.tearleads.session.documentContainerId).toBe("root-of-org-1");
  expect(app.localRoots()).toBe(0);
});

test("a device without a stored session still gets a local root", async () => {
  const app = await mountWhileRestoring();
  await app.restore(null);
  expect(app.localRoots()).toBe(1);
  expect(app.tearleads.session.documentContainerId).toBe("local-root");
});
