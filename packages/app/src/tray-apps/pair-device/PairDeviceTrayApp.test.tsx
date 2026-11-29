import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { DisplayProperties, SystemTrayProvider } from "@tearleads/windowing";
import { act, fireEvent, render, within } from "@testing-library/react";
import encodeQR from "qr";
import {
  cleanupIdentityManagerTestEnvironment,
  TestWebSocket,
} from "../../../test/helpers/identityManagerTestRuntime";
import "../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  openAcknowledgement,
  renderPairDeviceInRuntime,
  revealPairDeviceQr,
} from "../../../test/helpers/pairDeviceTestKit";
import { TRAY_APPS } from "../registry";
import { PairDeviceTrayApp } from "./PairDeviceTrayApp";

const originalWebSocket = globalThis.WebSocket;
beforeEach(() => Reflect.set(globalThis, "WebSocket", TestWebSocket));
afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("hides when no identity or recovery seed phrase is loaded", async () => {
  const { tearleads, view } =
    await renderPairDeviceInRuntime(PairDeviceTrayApp);
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x31),
  );
  await act(async () => {
    await tearleads.identity.importSeedPhrase(seedPhrase);
  });
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();

  const keyPackage = await tearleads.identity.exportKeyPackage();
  await act(async () => {
    await tearleads.identity.importKeyPackage({
      ...keyPackage,
      seedPhrase: undefined,
    });
  });
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();
});

test("gates the QR code behind acknowledgement, displays the exact SVG, logs disclosure, and restores focus", async () => {
  const onParentContextMenu = mock(() => {});
  const { getLogs, seedPhrase, view } = await renderPairDeviceInRuntime(
    PairDeviceTrayApp,
    0x32,
    {
      wrapTray: (node) => (
        <section onContextMenu={onParentContextMenu} role="application">
          {node}
        </section>
      ),
    },
  );
  const trigger = await view.findByRole("button", { name: "Pair Device" });
  trigger.focus();

  // Cancel without typing the phrase shows no QR and returns focus to trigger.
  openAcknowledgement(view);
  const confirmationDialog = view.getByRole("dialog", {
    name: "Reveal recovery QR code",
  });
  expect(
    confirmationDialog.closest(".mini-app-modal-backdrop--viewport"),
  ).not.toBeNull();
  fireEvent.contextMenu(confirmationDialog);
  expect(onParentContextMenu).not.toHaveBeenCalled();
  expect(
    (view.getByRole("button", { name: "Show QR Code" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Confirming displays the exact recovery key QR code in a viewport modal.
  revealPairDeviceQr(view);
  expect(getLogs()).toContain("Recovery QR code revealed");
  const dialog = view.getByRole("dialog", { name: "Recovery key QR code" });
  expect(dialog.closest(".mini-app-modal-backdrop--viewport")).not.toBeNull();
  const image = within(dialog).getByAltText("Recovery key QR code");
  const source = image.getAttribute("src") ?? "";
  expect(decodeURIComponent(source.slice("data:image/svg+xml,".length))).toBe(
    encodeQR((seedPhrase as string).toUpperCase(), "svg", {
      border: 4,
      ecc: "medium",
    }),
  );

  // Right-clicking inside the portaled dialog opens neither the tray nor pane menu.
  fireEvent.contextMenu(dialog);
  expect(onParentContextMenu).not.toHaveBeenCalled();
  expect(
    view.queryByRole("button", { name: "Disable Pair Device" }),
  ).toBeNull();

  // Close button hides the QR dialog and restores focus.
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Reopening requires a fresh acknowledgement; Escape closes the QR modal too.
  revealPairDeviceQr(view);
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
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
