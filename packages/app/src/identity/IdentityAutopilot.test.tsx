import { afterEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import { AppTestRuntimeScopeProbe } from "../../test/helpers/appRuntimeIdle";
import { waitForPaneKey } from "../../test/helpers/identity/accountNamePrompt";
import { destroyKeyPairFromIdentityManager } from "../../test/helpers/identity/identityPaneTestUtils";
import { waitForPersistedPaneSession } from "../../test/helpers/identity/localIdentityPersistenceTestUtils";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderPinnedDesktopPane,
  waitForSoleContact,
} from "../../test/helpers/pane/paneContactsTestKit";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  getExplorerContainerItem,
  getPanePublicKey,
  getPaneStatusText,
  openContacts,
  openExplorer,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const USER_ID_STATUS_PATTERN =
  /userId:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/u;

function getPaneUserId(view: ReturnType<typeof renderPane>): string {
  const match = USER_ID_STATUS_PATTERN.exec(getPaneStatusText(view));
  if (!match?.[1]) {
    throw new Error("Expected a registered pane user id.");
  }
  return match[1];
}

async function waitForRegisteredSession(
  view: ReturnType<typeof renderPane>,
): Promise<void> {
  await waitFor(
    () => {
      const statusText = getPaneStatusText(view);
      expect(statusText).not.toMatch(/userId:\s*none/);
      expect(statusText).not.toMatch(/session:\s*none/);
    },
    { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
  );
}

test(
  "autopilot generates a key pair and registers without manual actions",
  async () => {
    const view = renderPane({
      hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
    });

    // No clicks: the autopilot derives the key pair and boots the database.
    await waitFor(
      () => {
        const statusText = getPaneStatusText(view);
        expect(statusText).toMatch(/sqlite worker:\s*ready/);
        expect(statusText).toMatch(/publicKey:\s*[0-9a-f]{64}/u);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );

    // ...then registers and logs in, so a user id and live session appear.
    await waitForRegisteredSession(view);

    // Drain registration's follow-on sync before teardown destroys the worker.
    await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "autopilot bootstraps system containers before mini-app launch",
  async () => {
    // Runs against the real API app (not the minimal in-memory stubs) because
    // the two system folders now reach the tree by different routes that both
    // need a faithful server: Contacts is created device-first and promoted to
    // remote sync, while Trash is born with the organization — provisioned
    // server-side in the same transaction as the org registration and pulled
    // back in by SystemBootstrapProvider's root-lane poll. The stub register
    // handler neither provisions nor lists the eager Trash, so only a real
    // backend exercises the autopilot's bootstrap-gates-registration ordering
    // end to end.
    useTestApiAppHandlers();
    const view = renderPane({
      hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
    });

    // Registration is gated on system bootstrap completing (IdentityAutopilot
    // only registers once ensureBootstrapped() resolves completed), so a
    // registered session is itself evidence that bootstrap ran first — the
    // system containers and self contact asserted below already existed before
    // any mini-app was opened.
    await waitForRegisteredSession(view);
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);

    // Contacts arrives via device-first create + promotion; Trash arrives via
    // the eager server-side provision + root-lane poll. Both are present before
    // any mini-app opens.
    const explorer = await openExplorer(view);
    await waitFor(
      () => {
        expect(getExplorerContainerItem(explorer, "Contacts")).toBeTruthy();
        expect(getExplorerContainerItem(explorer, "Trash")).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    const contactsWindow = await openContacts(view);
    await waitForSoleContact(contactsWindow, "You");

    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "autopilot restores a persisted identity and does not re-register on reload",
  async () => {
    const localIdentityNamespace = `test-autopilot-reload-${crypto.randomUUID()}`;
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      localIdentityNamespace,
    });

    const view = renderPane({ hostConfig });
    await waitForPaneKey(view);
    const persistedPublicKey = getPanePublicKey(view);
    await waitForRegisteredSession(view);
    const firstUserId = getPaneUserId(view);
    await waitForPersistedPaneLocalIdentity(localIdentityNamespace);
    await waitForPersistedPaneSession(localIdentityNamespace);
    await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
    view.unmount();

    // On reload the autopilot must wait for the restore to settle and adopt the
    // persisted identity rather than clobbering it with a freshly generated key;
    // the restored session means it must NOT register a second time. The mock
    // register endpoint mints a fresh userId per call, so an identical userId
    // proves the session was restored rather than re-registered.
    const reloadedView = renderPane({ hostConfig });
    await waitFor(
      () => {
        const statusText = getPaneStatusText(reloadedView);
        expect(statusText).toMatch(/sqlite worker:\s*ready/);
        expect(statusText).toContain(`publicKey: ${persistedPublicKey}`);
        expect(statusText).not.toMatch(/userId:\s*none/);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );

    await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
    expect(getPaneUserId(reloadedView)).toBe(firstUserId);
    reloadedView.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test("autopilot stays idle when the profile opts out", async () => {
  const view = renderPane({ hostConfig: createTestHostConfig() });

  await waitForPaneRuntimeToSettle();

  const statusText = getPaneStatusText(view);
  expect(statusText).toMatch(/sqlite worker:\s*idle/);
  expect(statusText).not.toMatch(/publicKey:\s*[0-9a-f]{64}/u);
  expect(
    view.getByText(
      /Generate a key pair from the pane menu to boot this pane\./,
    ),
  ).toBeTruthy();

  view.unmount();
});

test(
  "autopilot does not re-provision after an explicit destroy",
  async () => {
    const view = renderPane({
      hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
    });

    // Let the autopilot provision an identity first.
    await waitForPaneKey(view);
    await waitForRegisteredSession(view);
    await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);

    // Explicitly destroy the key pair via Identity Manager + confirmation.
    await destroyKeyPairFromIdentityManager(view);

    // "Destroy stays destroyed": the autopilot must not auto-regenerate.
    await waitFor(() => {
      expect(getPaneStatusText(view)).toMatch(/publicKey:\s*none/);
    });
    await waitForPaneRuntimeToSettle();
    expect(getPaneStatusText(view)).toMatch(/publicKey:\s*none/);

    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test("autopilot stays idle for an inactive workspace even with the flags on", async () => {
  // The regular app mounts every workspace runtime concurrently; an inactive
  // workspace passes autoProvisionEnabled=false so it must not provision a
  // second identity/org behind the scenes. No key pair means no registration.
  const view = renderPinnedDesktopPane({
    autoProvisionEnabled: false,
    children: <AppTestRuntimeScopeProbe />,
    hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
  });

  await waitForPaneRuntimeToSettle();

  const statusText = getPaneStatusText(view);
  expect(statusText).toMatch(/sqlite worker:\s*idle/);
  expect(statusText).not.toMatch(/publicKey:\s*[0-9a-f]{64}/u);

  view.unmount();
});
