import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { DisplayProperties, SystemTrayProvider } from "@tearleads/windowing";
import { act, fireEvent, render, within } from "@testing-library/react";
import {
  cleanupIdentityManagerTestEnvironment,
  TestWebSocket,
} from "../../../test/helpers/identityManagerTestRuntime";
import "../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  openPairDeviceDialog,
  renderPairDeviceInRuntime,
} from "../../../test/helpers/pairDeviceTestKit";
import { TRAY_APPS } from "../registry";
import { PairDeviceTrayApp } from "./PairDeviceTrayApp";

const originalWebSocket = globalThis.WebSocket;
beforeEach(() => Reflect.set(globalThis, "WebSocket", TestWebSocket));
afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("hides when unauthenticated and stays available for seedless device-backed identities", async () => {
  const { tearleads, view } =
    await renderPairDeviceInRuntime(PairDeviceTrayApp);
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x31),
  );
  await act(async () => {
    await tearleads.identity.importSeedPhrase(seedPhrase);
  });
  // Unauthenticated identity does not show Pair Device.
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  await act(async () => {
    tearleads.session.setContext({
      authToken: "test-token",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    });
  });
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();

  // Discarding root secrets (seedless paired install) keeps Pair Device available!
  await act(async () => {
    await tearleads.identity.discardRootSecrets();
  });
  expect(tearleads.identity.seedPhrase).toBeNull();
  expect(tearleads.identity.signingKeyPair).toBeNull();
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();
});

test("opens the public-key pairing approval dialog in a viewport modal and restores focus", async () => {
  const onParentContextMenu = mock(() => {});
  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x32, {
    seedless: true,
    wrapTray: (node) => (
      <section onContextMenu={onParentContextMenu} role="application">
        {node}
      </section>
    ),
  });
  const trigger = await view.findByRole("button", { name: "Pair Device" });
  trigger.focus();

  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair a new device" });
  expect(dialog.closest(".mini-app-modal-backdrop--viewport")).not.toBeNull();
  expect(
    within(dialog).getByRole("button", { name: "Scan Pairing QR Code" }),
  ).toBeTruthy();
  expect(within(dialog).getByLabelText("Pairing code")).toBeTruthy();

  // Right-clicking inside the portaled dialog opens neither the tray nor pane menu.
  fireEvent.contextMenu(dialog);
  expect(onParentContextMenu).not.toHaveBeenCalled();
  expect(
    view.queryByRole("button", { name: "Disable Pair Device" }),
  ).toBeNull();

  // Cancel closes the dialog and restores focus.
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Escape closes the dialog too.
  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair a new device" })).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("Pair Device can be disabled from its tray context menu", async () => {
  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x39);
  fireEvent.contextMenu(view.getByRole("button", { name: "Pair Device" }));
  fireEvent.click(view.getByRole("button", { name: "Disable Pair Device" }));
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();
});

test("Pair Device starts enabled in TRAY_APPS and remembers its Settings switch", () => {
  const renderSettings = () =>
    render(
      <SystemTrayProvider
        definition={TRAY_APPS}
        storageKey="test.tray.disabled"
      >
        <DisplayProperties />
      </SystemTrayProvider>,
    );

  const view = renderSettings();
  const toggle = view.getByRole("switch", { name: "Pair Device" });
  expect(toggle).toHaveProperty("checked", true);
  fireEvent.click(toggle);
  expect(toggle).toHaveProperty("checked", false);

  view.unmount();
  const remounted = renderSettings();
  expect(remounted.getByRole("switch", { name: "Pair Device" })).toHaveProperty(
    "checked",
    false,
  );
});
