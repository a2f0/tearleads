import { afterEach, expect, test } from "bun:test";
import { parseArtifactSigner } from "@tearleads/crypto";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { createDeviceKeyOnlyInstall } from "../../test/helpers/deviceKeyOnlyInstall";
import {
  interact,
  openWindowMenuDialog,
} from "../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  openExplorer,
} from "../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  openOrgManager,
  shareContainerWithGroup,
} from "../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  listProxiedApiRequests,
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
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
} from "../../test/helpers/paneTestUtils";
import { createPersistedPaneStorage } from "../../test/helpers/persistedPaneStorage";
import type { AppHostConfig } from "../host/AppHostConfig";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const GROUP_NAME = "Signed by a paired device";

/** Reloads the app as an install whose page holds no secret key at all. */
async function reloadWithoutPageSecrets(hostConfig: AppHostConfig) {
  const app = renderLifecyclePane(hostConfig);
  await waitFor(() => expect(app.sdk().session.isAuthenticated).toBe(true), {
    timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  });
  const { crypto } = app.sdk().runtime.input();
  expect(crypto.signingKeyPair).toBeNull();
  expect(crypto.encapsulationKeyPair).toBeNull();
  expect(crypto.userEncryptionSecretKeys ?? []).toEqual([]);
  await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
  return app;
}

/** Opens the organization's policy history and waits for its first version. */
async function expectReadableHistory(pane: HTMLElement) {
  const inPane = within(pane);
  await interact(() => {
    fireEvent.click(inPane.getByRole("button", { name: "Organization" }));
  });
  const tab = await inPane.findByRole("tab", { name: "Policy history" });
  await interact(() => {
    fireEvent.click(tab);
  });
  await inPane.findByText("Version 1", undefined, {
    timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  });
  // Admins, Members, and the group that the paired device signed.
  expect(inPane.getAllByText(/^Group created: /u)).toHaveLength(3);
}

/** Who signed each group state that the app sent from `start` on. */
function sentGroupStateSigners(start: number): string[] {
  return listProxiedApiRequests()
    .slice(start)
    .filter(({ method }) => method === "PUT" || method === "POST")
    .flatMap(({ requestBody }) =>
      Array.from(
        (requestBody ?? "").matchAll(/"signerDeviceId":"([^"]+)"/gu),
        (match) => parseArtifactSigner(match[1] ?? "").kind,
      ),
    );
}

test(
  "an install without root keys creates and shares with a group, and reads its name and history after a restart",
  async () => {
    useTestApiAppHandlers();
    const namespace = `test-device-key-organization-${crypto.randomUUID()}`;
    const storage = createPersistedPaneStorage();
    const createLocalKeyring = createSharedMemoryLocalKeyringFactory();
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      createLocalKeyring,
      localIdentityNamespace: namespace,
    }).withOverrides(storage.hostOverrides());
    await createDeviceKeyOnlyInstall(hostConfig, namespace, createLocalKeyring);

    const app = await reloadWithoutPageSecrets(hostConfig);
    const requestStart = listProxiedApiRequests().length;
    await openOrgManager(app.pane);
    const dialog = await openWindowMenuDialog({
      dialogName: "New Group",
      itemName: "New Group",
      scope: app.pane,
      timeoutMs: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
    });
    await interact(() => {
      fireEvent.change(within(dialog).getByLabelText("Group name"), {
        target: { value: GROUP_NAME },
      });
    });
    await interact(() => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    });
    await within(app.pane).findByText(GROUP_NAME, undefined, {
      timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
    });
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);

    await openExplorer(app.pane);
    await createChildContainer(app.pane, "Team documents");
    await shareContainerWithGroup(
      app.pane,
      "Team documents",
      GROUP_NAME,
      "read",
    );
    const signers = sentGroupStateSigners(requestStart);
    expect(signers.length).toBeGreaterThan(0);
    expect(new Set(signers)).toEqual(new Set(["device"]));
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
    await unmountLifecyclePane(app);

    const restarted = await reloadWithoutPageSecrets(hostConfig);
    await openOrgManager(restarted.pane);
    await interact(() => {
      fireEvent.click(
        within(restarted.pane).getByRole("button", { name: "Groups" }),
      );
    });
    await within(restarted.pane).findByText(GROUP_NAME, undefined, {
      timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
    });
    await expectReadableHistory(restarted.pane);
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
    await unmountLifecyclePane(restarted);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 6,
);
