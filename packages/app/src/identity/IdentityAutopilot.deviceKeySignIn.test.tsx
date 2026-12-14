import { afterEach, expect, spyOn, test } from "bun:test";
import { act, waitFor, within } from "@testing-library/react";
import { openIdentityManagerFromPane } from "../../test/helpers/identityPaneTestUtils";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
} from "../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createSharedMemoryLocalKeyringFactory,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../test/helpers/paneTestUtils";
import { createPersistedPaneStorage } from "../../test/helpers/persistedPaneStorage";
import type { AppHostConfig } from "../host/AppHostConfig";
import { LocalIdentityRepository } from "../providers/identity/localIdentityRegistry";
import { localIdentityScope } from "../providers/local-keyring/localKeyringScopes";
import {
  AUTO_SIGN_IN_INCOMPLETE_MESSAGE,
  DEVICE_KEY_RECOVERY_HINT,
} from "./autoAuthentication";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const SIGNING_IN_TITLE = "Signing you in";

function removePersistedSession(namespace: string): void {
  const prefix = `tearleads.local-session:${namespace}.left:`;
  const keys = Array.from(
    { length: globalThis.localStorage.length },
    (_, index) => globalThis.localStorage.key(index),
  ).filter((key) => key?.startsWith(prefix));
  expect(keys).toHaveLength(1);
  for (const key of keys) {
    if (key) globalThis.localStorage.removeItem(key);
  }
}

/**
 * A device that signed in, enrolled its device key, and then holds what a
 * paired device does: the account's public root keys and that device key,
 * with no root signing key in memory or in its stored identity.
 */
async function createDeviceKeyOnlyInstall(
  hostConfig: AppHostConfig,
  namespace: string,
  createLocalKeyring: ReturnType<typeof createSharedMemoryLocalKeyringFactory>,
) {
  const first = renderLifecyclePane(hostConfig);
  await waitFor(() => expect(first.sdk().session.isAuthenticated).toBe(true), {
    timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  });
  await waitForPersistedPaneLocalIdentity(namespace);
  await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
  const userId = first.sdk().session.userId;
  const signingFingerprint = first.sdk().identity.signingFingerprint;
  await act(async () => {
    await first.sdk().identity.discardRootSecrets();
  });
  const paneNamespace = `${namespace}.left`;
  await new LocalIdentityRepository({
    keyring: createLocalKeyring(),
    scope: localIdentityScope(paneNamespace),
    storage: globalThis.localStorage,
    storageKey: `tearleads.local-identity-registry:${paneNamespace}`,
  }).upsert(await first.sdk().identity.exportKeyPackage());
  await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
  await unmountLifecyclePane(first);
  return { signingFingerprint, userId };
}

test(
  "an install that holds only its device key stays signed in across reloads, and says so when it cannot sign in",
  async () => {
    useTestApiAppHandlers();
    const namespace = `test-device-key-reload-${crypto.randomUUID()}`;
    const storage = createPersistedPaneStorage();
    const createLocalKeyring = createSharedMemoryLocalKeyringFactory();
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      createLocalKeyring,
      localIdentityNamespace: namespace,
    }).withOverrides({ createSQLiteRuntime: storage.createRuntime });

    const originalFetch = globalThis.fetch;
    let failChallenge = false;
    const authRequests: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...args: Parameters<typeof fetch>) => {
          const request = new Request(...args);
          const pathname = new URL(request.url).pathname;
          if (request.method === "POST" && pathname.startsWith("/auth/")) {
            authRequests.push(pathname);
            if (failChallenge && pathname === "/auth/challenge") {
              return new Response(null, { status: 503 });
            }
          }
          return originalFetch(...args);
        },
        { preconnect: originalFetch.preconnect },
      ),
    );

    try {
      const { signingFingerprint, userId } = await createDeviceKeyOnlyInstall(
        hostConfig,
        namespace,
        createLocalKeyring,
      );
      expect(userId).not.toBeNull();

      // Reload with the stored session: restored without a sign-in, and able
      // to sign what it writes with its device key, the only key it holds.
      authRequests.length = 0;
      const restored = renderLifecyclePane(hostConfig);
      await waitFor(
        async () => {
          expect(restored.sdk().session.isAuthenticated).toBe(true);
          const engineClient = restored.engineClient();
          if (engineClient && userId) {
            const enrollmentRes = await engineClient.dispatch({
              identityTrustDomain: "http://localhost:3001",
              method: "getDeviceEnrollment",
              userId,
            });
            expect(enrollmentRes.kind).toBe("deviceEnrollment");
            if (enrollmentRes.kind === "deviceEnrollment") {
              expect(enrollmentRes.enrollment?.status).toBe("enrolled");
              expect(enrollmentRes.enrollment?.deviceId).toBeTruthy();
            }
          } else {
            expect(
              restored.sdk().runtime.input().crypto.artifactSigner?.deviceName,
            ).toMatch(/^device:/u);
          }
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(restored.sdk().session.userId).toBe(userId);
      expect(restored.sdk().identity.signingKeyPair).toBeNull();
      expect(authRequests).not.toContain("/auth/challenge");
      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      await unmountLifecyclePane(restored);

      // Reload with no stored session and a server that cannot be reached:
      // one attempt, then the reason and what to do, not a sign-in that is
      // not happening.
      removePersistedSession(namespace);
      failChallenge = true;
      authRequests.length = 0;
      const unreachable = renderLifecyclePane(hostConfig);
      const manager = await openIdentityManagerFromPane(unreachable.view);
      await waitFor(
        () =>
          expect(manager.textContent).toContain(
            `${AUTO_SIGN_IN_INCOMPLETE_MESSAGE} ${DEVICE_KEY_RECOVERY_HINT}`,
          ),
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
      expect(unreachable.sdk().identity.signingKeyPair).toBeNull();
      expect(unreachable.sdk().session.isAuthenticated).toBe(false);
      expect(
        within(manager).getByRole("button", { name: "Login" }),
      ).toBeTruthy();
      expect(unreachable.view.container.textContent).not.toContain(
        SIGNING_IN_TITLE,
      );
      expect(authRequests).toEqual(["/auth/challenge"]);
      await unmountLifecyclePane(unreachable);

      // Reload with the server back: it signs in with its device key, without
      // the user acting and without registering.
      failChallenge = false;
      authRequests.length = 0;
      const reloaded = renderLifecyclePane(hostConfig);
      await waitFor(
        () => expect(reloaded.sdk().session.isAuthenticated).toBe(true),
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(reloaded.sdk().session.userId).toBe(userId);
      expect(reloaded.sdk().identity.signingFingerprint).toBe(
        signingFingerprint,
      );
      expect(reloaded.sdk().identity.signingKeyPair).toBeNull();
      expect(authRequests).toContain("/auth/verify");
      expect(authRequests).not.toContain("/auth/register");
      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      expect(reloaded.view.container.textContent).not.toContain(
        SIGNING_IN_TITLE,
      );
      await unmountLifecyclePane(reloaded);
    } finally {
      fetchSpy.mockRestore();
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 6,
);
