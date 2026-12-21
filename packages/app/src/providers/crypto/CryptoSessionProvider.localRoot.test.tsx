import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { act, cleanup, render } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import { CryptoSessionProvider } from "./CryptoSessionProvider";
import {
  mockProviderSurroundings,
  TEST_API_BASE_URL,
} from "./cryptoSessionProvider.testFixtures";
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
 * test decides when the stored session has been read and when the engine answers.
 */
async function mountWhileRestoring() {
  const identity = {
    signingFingerprint: FINGERPRINT,
    signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
  };
  let localRoots = 0;
  let engineIsFree = Promise.resolve();
  const { client } = createFakeEngineClient({
    async dispatch(command) {
      if (command.method === "getOrganizationRoot") {
        const { organizationId } = command.input;
        await engineIsFree;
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
    apiBaseUrl: TEST_API_BASE_URL,
    blobStore: createMemoryBlobStore(),
    identity,
  });
  restores.push(() => tearleads.dispose());
  let finishRestore: (session: StoredSession) => void = () => undefined;
  const stored = new Promise<StoredSession>((resolve) => {
    finishRestore = resolve;
  });
  const spies = [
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
  restores.push(
    ...spies.map((spy) => () => spy.mockRestore()),
    ...mockProviderSurroundings({
      client,
      database: "ready",
      identity,
      tearleads,
    }),
  );
  const settle = () => act(async () => void (await Bun.sleep(0)));
  render(<CryptoSessionProvider>{null}</CryptoSessionProvider>);
  await settle();
  return {
    /** Keeps the engine busy until the returned function is called. */
    keepEngineBusy() {
      const work = Promise.withResolvers<void>();
      engineIsFree = work.promise;
      return async () => {
        work.resolve();
        await settle();
      };
    },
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

  const finishWork = app.keepEngineBusy();
  await app.restore({
    authToken: "token",
    defaultOrganizationId: "org-1",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: "alice",
  } as StoredSession);
  // What the engine said without a session does not count for this one.
  expect(app.tearleads.session.userId).toBe("alice");
  expect(app.localRoots()).toBe(0);

  await finishWork();
  expect(app.tearleads.session.documentContainerId).toBe("root-of-org-1");
  expect(app.localRoots()).toBe(0);
});

test("a device without a stored session still gets a local root", async () => {
  const app = await mountWhileRestoring();
  await app.restore(null);
  expect(app.localRoots()).toBe(1);
  expect(app.tearleads.session.documentContainerId).toBe("local-root");
});
