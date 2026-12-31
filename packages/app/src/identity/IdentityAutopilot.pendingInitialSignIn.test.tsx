import { afterEach, expect, spyOn, test } from "bun:test";
import { waitFor, within } from "@testing-library/react";
import {
  answerAccountNamePrompt,
  chooseNewIdentity,
  confirmRecoveryKeyBackup,
  sealedAccountNamingRecord,
} from "../../test/helpers/identity/accountNamePrompt";
import { openIdentityManagerFromPane } from "../../test/helpers/identity/identityPaneTestUtils";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
} from "../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createSharedMemoryLocalKeyringFactory,
  createTestHostConfig,
  openContacts,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../test/helpers/pane/paneTestUtils";
import { createPersistedPaneStorage } from "../../test/helpers/persistedPaneStorage";
import { AUTO_SIGN_IN_INCOMPLETE_MESSAGE } from "./autoAuthentication";
import {
  createLegalTermsAgreementStore,
  KEPT_LEGAL_TERMS_STORAGE_PREFIX,
} from "./onboarding/legalTermsAgreement";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const LOCAL_CRYPTO_SESSION_STORAGE_PREFIX = "tearleads.local-session:";

function findPersistedSessionKey(namespace: string): string | null {
  const prefix = `${LOCAL_CRYPTO_SESSION_STORAGE_PREFIX}${namespace}.left:`;
  for (let index = 0; index < globalThis.localStorage.length; index += 1) {
    const key = globalThis.localStorage.key(index);
    if (key?.startsWith(prefix)) return key;
  }
  return null;
}

test(
  "reloading between registration and sign-in finishes signing in, names the self contact, and still honors explicit logout",
  async () => {
    useTestApiAppHandlers();
    const namespace = `test-interrupted-first-signin-${crypto.randomUUID()}`;
    const storage = createPersistedPaneStorage();
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      createLocalKeyring: createSharedMemoryLocalKeyringFactory(),
      localIdentityNamespace: namespace,
      promptAccountName: true,
    }).withOverrides(storage.hostOverrides());

    // Hold /auth/verify during first launch so the page unmounts after
    // POST /auth/register committed and persisted the signed-out session.
    const originalFetch = globalThis.fetch;
    let holdVerify = true;
    let failVerify = false;
    let verifyRequests = 0;
    const verifyHeld = Promise.withResolvers<void>();
    const releaseVerify = Promise.withResolvers<void>();
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...args: Parameters<typeof fetch>) => {
          const request = new Request(...args);
          const pathname = new URL(request.url).pathname;
          if (pathname === "/auth/verify" && request.method === "POST") {
            verifyRequests += 1;
            if (holdVerify) {
              verifyHeld.resolve();
              await releaseVerify.promise;
              return new Response(null, { status: 503 });
            }
            if (failVerify) {
              return new Response(null, { status: 503 });
            }
          }
          return originalFetch(...args);
        },
        { preconnect: originalFetch.preconnect },
      ),
    );

    try {
      const agreed = createLegalTermsAgreementStore();
      agreed.agree();
      const first = renderLifecyclePane(hostConfig, {
        legalTermsAgreement: agreed,
      });
      const manager = await openIdentityManagerFromPane(first.view);
      await chooseNewIdentity(manager);
      await answerAccountNamePrompt(
        manager,
        "Bob",
        PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
      );
      await confirmRecoveryKeyBackup(manager, PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      await waitForPersistedPaneLocalIdentity(namespace);
      await verifyHeld.promise;

      // Wait until the registered session (with userId and pendingInitialSignIn)
      // has been persisted while still unauthenticated.
      await waitFor(
        () => {
          expect(first.sdk().session.userId).not.toBeNull();
          expect(first.sdk().session.isAuthenticated).toBe(false);
          expect(first.sdk().session.pendingInitialSignIn).toBe(true);
          expect(findPersistedSessionKey(namespace)).not.toBeNull();
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      const registeredUserId = first.sdk().session.userId;
      const signingFingerprint = first.sdk().identity.signingFingerprint;
      expect(signingFingerprint).not.toBeNull();
      // Also prove recovery does not hang waiting on legal terms when the
      // kept localStorage agreement record is absent.
      if (signingFingerprint) {
        globalThis.localStorage.removeItem(
          `${KEPT_LEGAL_TERMS_STORAGE_PREFIX}${signingFingerprint}`,
        );
      }

      // Abort the held /auth/verify and unmount as a reload would.
      releaseVerify.resolve();
      await unmountLifecyclePane(first);

      // Reload while /auth/verify transiently fails: tries once, reports the
      // incomplete sign-in without hot-looping, and keeps pendingInitialSignIn.
      holdVerify = false;
      failVerify = true;
      const verifyCountBeforeOffline = verifyRequests;
      const offlineReload = renderLifecyclePane(hostConfig, {
        legalTermsAgreement: createLegalTermsAgreementStore(),
      });
      await waitFor(
        () => {
          expect(offlineReload.sdk().session.userId).toBe(registeredUserId);
          expect(verifyRequests).toBeGreaterThan(verifyCountBeforeOffline);
          expect(offlineReload.view.container.textContent).toContain(
            "Authentication failed",
          );
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
      const offlineManager = await openIdentityManagerFromPane(
        offlineReload.view,
      );
      expect(
        within(offlineManager).getByRole("button", { name: "Login" }),
      ).toBeTruthy();
      // The reason the autopilot gave up shows beside the Login it asks for.
      expect(offlineManager.textContent).toContain(
        AUTO_SIGN_IN_INCOMPLETE_MESSAGE,
      );
      expect(
        within(offlineManager).queryByRole("button", { name: "Register" }),
      ).toBeNull();
      expect(verifyRequests).toBe(verifyCountBeforeOffline + 1);
      expect(offlineReload.sdk().session.isAuthenticated).toBe(false);
      expect(offlineReload.sdk().session.pendingInitialSignIn).toBe(true);
      await unmountLifecyclePane(offlineReload);

      // Reload back online: autopilot signs in (without re-registering), clears
      // pendingInitialSignIn, and names the self contact "Bob".
      failVerify = false;
      const onlineReload = renderLifecyclePane(hostConfig, {
        legalTermsAgreement: createLegalTermsAgreementStore(),
      });
      const reRegister = spyOn(onlineReload.sdk().session, "registerIdentity");
      await waitFor(
        () => {
          expect(onlineReload.sdk().session.userId).toBe(registeredUserId);
          expect(onlineReload.sdk().session.isAuthenticated).toBe(true);
          expect(onlineReload.sdk().session.pendingInitialSignIn).toBe(false);
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(reRegister).not.toHaveBeenCalled();

      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      const contactsWindow = await openContacts(onlineReload.view);
      await waitFor(
        () => {
          expect(
            within(contactsWindow).getAllByRole("button", { name: "Bob" }),
          ).toHaveLength(1);
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitFor(
        () => expect(sealedAccountNamingRecord(namespace)).toBeNull(),
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );

      // Explicit logout persists a signed-out session without pendingInitialSignIn,
      // so a subsequent reload must stay signed out.
      const beforeLogoutEnvelope =
        globalThis.localStorage.getItem(
          findPersistedSessionKey(namespace) ?? "",
        ) ?? "";
      await onlineReload.sdk().session.logoutRemote();
      await waitFor(
        () => {
          expect(onlineReload.sdk().session.isAuthenticated).toBe(false);
          expect(onlineReload.sdk().session.pendingInitialSignIn).toBe(false);
          expect(
            globalThis.localStorage.getItem(
              findPersistedSessionKey(namespace) ?? "",
            ),
          ).not.toBe(beforeLogoutEnvelope);
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
      await unmountLifecyclePane(onlineReload);

      const verifyCountBeforePostLogoutReload = verifyRequests;
      const postLogoutReload = renderLifecyclePane(hostConfig, {
        legalTermsAgreement: createLegalTermsAgreementStore(),
      });
      await waitFor(
        () => {
          expect(postLogoutReload.sdk().session.userId).toBe(registeredUserId);
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
      expect(postLogoutReload.sdk().session.isAuthenticated).toBe(false);
      expect(postLogoutReload.sdk().session.pendingInitialSignIn).toBe(false);
      expect(verifyRequests).toBe(verifyCountBeforePostLogoutReload);
      await unmountLifecyclePane(postLogoutReload);
    } finally {
      releaseVerify.resolve();
      fetchSpy.mockRestore();
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 6,
);
