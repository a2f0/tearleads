import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  type DevicePairingCandidate,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import {
  createIdentitySeedPhraseFromEntropy,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { DisplayProperties, SystemTrayProvider } from "@tearleads/windowing";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import {
  cleanupIdentityManagerTestEnvironment,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import "../../../test/helpers/msw/server";
import * as enginePairingAndDevices from "@tearleads/client-sdk/engine-workflows";
import {
  openPairDeviceDialog,
  renderPairDeviceInRuntime,
} from "../../../test/helpers/identity/pairDeviceTestKit";
import { capturePairingPollInterval } from "../../../test/helpers/identity/pairingPollInterval";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import * as enginePairingInitiator from "../../providers/engine/enginePairingInitiator";
import { TRAY_APPS } from "../registry";
import { PairDeviceTrayApp } from "./PairDeviceTrayApp";

const PAIRING_SAMPLE = {
  expiresAt: "2026-12-04T12:00:00.000Z",
  pairingId: "pairing-tray-1",
  sasCode: "QWER-TYUI",
  token: "tearleads-pair:v1:tray-token",
} as const;

const originalWebSocket = globalThis.WebSocket;
const activeSpies: Array<{ mockRestore(): void }> = [];
function trackSpy<T extends { mockRestore(): void }>(spy: T): T {
  activeSpies.push(spy);
  return spy;
}

async function setupApprovedTargetPairing(entropyByte: number, userId: string) {
  const targetSeed = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(entropyByte),
  );
  const targetKeyPairs = generateIdentityKeyPairsFromSeedPhrase(targetSeed);
  const targetFingerprint = await toFingerprint(
    targetKeyPairs.signingKeyPair.signingPublicKey,
  );
  trackSpy(
    spyOn(enginePairingAndDevices, "startEngineDevicePairing"),
  ).mockResolvedValue({
    pairing: PAIRING_SAMPLE,
    status: "started",
  });
  trackSpy(
    spyOn(enginePairingAndDevices, "pollEngineDevicePairing"),
  ).mockResolvedValue({
    rootIdentity: {
      encapsulationPublicKey: targetKeyPairs.encapsulationKeyPair.publicKey,
      signingFingerprint: targetFingerprint,
      signingPublicKey: targetKeyPairs.signingKeyPair.signingPublicKey,
    },
    signingFingerprint: targetFingerprint,
    status: "approved",
    userId,
  });
  trackSpy(
    spyOn(enginePairingInitiator, "exportEnginePairingSessionHandoff"),
  ).mockResolvedValue({ pairingId: PAIRING_SAMPLE.pairingId });
  return { targetFingerprint, targetSeed };
}
beforeEach(() => Reflect.set(globalThis, "WebSocket", TestWebSocket));
afterEach(async () => {
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  await cleanupIdentityManagerTestEnvironment();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("opens pair-this-device directly when unauthenticated and offers both directions once authenticated or seedless", async () => {
  const { tearleads, view } =
    await renderPairDeviceInRuntime(PairDeviceTrayApp);
  const startPairing = trackSpy(
    spyOn(enginePairingAndDevices, "startEngineDevicePairing"),
  ).mockResolvedValue({
    pairing: PAIRING_SAMPLE,
    status: "started",
  });
  const cancelPairing = trackSpy(
    spyOn(enginePairingAndDevices, "cancelEngineDevicePairing"),
  ).mockResolvedValue(undefined);

  // Unauthenticated / keyless installs can pair THIS device straight from the tray.
  const trigger = await view.findByRole("button", { name: "Pair Device" });
  trigger.focus();
  openPairDeviceDialog(view);
  const keylessDialog = view.getByRole("dialog", { name: "Pair this device" });
  expect(within(keylessDialog).queryByRole("tablist")).toBeNull();
  await waitFor(() => {
    expect(within(keylessDialog).getByText("QWER-TYUI")).toBeTruthy();
  });
  expect(
    (
      within(keylessDialog).getByLabelText(
        "This device's pairing code",
      ) as HTMLInputElement
    ).value,
  ).toBe(PAIRING_SAMPLE.token);

  fireEvent.click(within(keylessDialog).getByRole("button", { name: "Close" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(cancelPairing).toHaveBeenCalledWith(
    expect.anything(),
    PAIRING_SAMPLE.pairingId,
  );
  expect(document.activeElement).toBe(trigger);

  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x31),
  );
  await act(async () => {
    await tearleads.identity.importSeedPhrase(seedPhrase);
  });
  // Signed-out identity still shows Pair Device (pair-this-device only).
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();

  await act(async () => {
    tearleads.session.setContext({
      authToken: "test-token",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    });
  });
  // Discarding root secrets (seedless paired install) keeps both directions available.
  await act(async () => {
    await tearleads.identity.discardRootSecrets();
  });
  expect(tearleads.identity.seedPhrase).toBeNull();
  expect(tearleads.identity.signingKeyPair).toBeNull();

  startPairing.mockClear();
  openPairDeviceDialog(view);
  const bothDialog = view.getByRole("dialog", { name: "Pair Device" });
  // Opening authenticated defaults to approving another device without starting a rendezvous.
  expect(startPairing).not.toHaveBeenCalled();
  const approveTab = within(bothDialog).getByRole("tab", {
    name: "Pair another device",
  });
  const selfTab = within(bothDialog).getByRole("tab", {
    name: "Pair this device",
  });
  expect(approveTab.getAttribute("aria-selected")).toBe("true");
  expect(selfTab.getAttribute("aria-selected")).toBe("false");
});

test("supports switching between both directions with mouse and keyboard, cancels pending rendezvous, and restores focus", async () => {
  const onParentContextMenu = mock(() => {});
  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x32, {
    seedless: true,
    wrapTray: (node) => (
      <section onContextMenu={onParentContextMenu} role="application">
        {node}
      </section>
    ),
  });
  const startPairing = trackSpy(
    spyOn(enginePairingAndDevices, "startEngineDevicePairing"),
  ).mockResolvedValue({
    pairing: PAIRING_SAMPLE,
    status: "started",
  });
  const cancelPairing = trackSpy(
    spyOn(enginePairingAndDevices, "cancelEngineDevicePairing"),
  ).mockResolvedValue(undefined);

  const trigger = await view.findByRole("button", { name: "Pair Device" });
  trigger.focus();

  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair Device" });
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

  // Keyboard navigation switches to "Pair this device" and starts a rendezvous.
  const approveTab = within(dialog).getByRole("tab", {
    name: "Pair another device",
  });
  fireEvent.keyDown(approveTab, { key: "ArrowRight" });
  await waitFor(() => {
    expect(within(dialog).getByText("QWER-TYUI")).toBeTruthy();
  });
  expect(startPairing).toHaveBeenCalledTimes(1);

  // Switching back to "Pair another device" cancels the unused rendezvous cleanly.
  fireEvent.click(approveTab);
  expect(cancelPairing).toHaveBeenCalledWith(
    expect.anything(),
    PAIRING_SAMPLE.pairingId,
  );
  expect(within(dialog).getByLabelText("Pairing code")).toBeTruthy();

  // Cancel closes the dialog and restores focus.
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Escape closes the dialog too.
  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("completes pair-this-device from the tray dialog and shows paired confirmation", async () => {
  const pollCapture = capturePairingPollInterval();

  try {
    const { getLogs, tearleads, view } =
      await renderPairDeviceInRuntime(PairDeviceTrayApp);
    const { targetFingerprint, targetSeed } = await setupApprovedTargetPairing(
      0x41,
      "user-paired",
    );
    trackSpy(
      spyOn(enginePairingAndDevices, "finishEngineDevicePairing"),
    ).mockImplementation(async () => {
      await tearleads.identity.importSeedPhrase(targetSeed);
      tearleads.session.setContext({
        authToken: "paired-token",
        isAuthenticated: true,
        organizationId: "org-paired",
        userId: "user-paired",
      });
      return {
        deviceId: "dev12345-1111-4111-8111-111111111111",
        signingFingerprint: targetFingerprint,
        status: "paired",
        userId: "user-paired",
      };
    });

    const trigger = await view.findByRole("button", { name: "Pair Device" });
    trigger.focus();
    openPairDeviceDialog(view);
    const dialog = view.getByRole("dialog", { name: "Pair this device" });
    await waitFor(() => {
      expect(within(dialog).getByText("QWER-TYUI")).toBeTruthy();
      expect(pollCapture.hasPoll()).toBe(true);
    });

    await act(async () => {
      pollCapture.poll();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("Confirm account to join")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Pair with this account" }),
      );
      await Promise.resolve();
    });

    const pairedDialog = await view.findByRole("dialog", {
      name: "Device paired",
    });
    expect(
      within(pairedDialog).getByText(
        "This device (dev12345) is now paired and signed in.",
      ),
    ).toBeTruthy();
    expect(getLogs()).toContain("Paired this device (dev12345)");

    fireEvent.click(within(pairedDialog).getByRole("button", { name: "Done" }));
    expect(view.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    pollCapture.restore();
  }
});

test("switches from an active account via pair-this-device through 2FA without closing the dialog", async () => {
  const pollCapture = capturePairingPollInterval();

  try {
    const { tearleads, view } = await renderPairDeviceInRuntime(
      PairDeviceTrayApp,
      0x42,
    );
    const originalFingerprint = tearleads.identity.signingFingerprint;
    if (!originalFingerprint) throw new Error("expected initial fingerprint");

    const { targetFingerprint, targetSeed } = await setupApprovedTargetPairing(
      0x43,
      "user-b",
    );
    let finishAttempt = 0;
    const finishPairing = trackSpy(
      spyOn(enginePairingAndDevices, "finishEngineDevicePairing"),
    ).mockImplementation(async (_client, _sdk, _pairingId, _fp, options) => {
      finishAttempt += 1;
      if (finishAttempt === 1) {
        throw new TwoFactorLoginError("two_factor_required");
      }
      expect(options).toEqual({
        twoFactor: { code: "654321", method: "totp", rememberDevice: false },
      });
      await tearleads.identity.importSeedPhrase(targetSeed);
      tearleads.session.setContext({
        authToken: "target-token",
        isAuthenticated: true,
        organizationId: "org-b",
        userId: "user-b",
      });
      return {
        deviceId: "dev99999-1111-4111-8111-111111111111",
        signingFingerprint: targetFingerprint,
        status: "paired",
        userId: "user-b",
      };
    });

    openPairDeviceDialog(view);
    const dialog = view.getByRole("dialog", { name: "Pair Device" });
    fireEvent.click(
      within(dialog).getByRole("tab", { name: "Pair this device" }),
    );
    await waitFor(() => {
      expect(within(dialog).getByText("QWER-TYUI")).toBeTruthy();
      expect(pollCapture.hasPoll()).toBe(true);
    });

    await act(async () => {
      pollCapture.poll();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("Confirm account to join")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Pair with this account" }),
      );
      await Promise.resolve();
    });

    // Dialog stayed open through the 2FA rollback and now asks for the 2FA code.
    await waitFor(() => {
      expect(within(dialog).getByText("Verify two-factor code")).toBeTruthy();
    });
    expect(tearleads.identity.signingFingerprint).toBe(originalFingerprint);

    fireEvent.change(within(dialog).getByPlaceholderText("123456"), {
      target: { value: "654321" },
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Verify" }));
      await Promise.resolve();
    });

    const pairedDialog = await view.findByRole("dialog", {
      name: "Device paired",
    });
    expect(finishPairing).toHaveBeenCalledTimes(2);
    expect(tearleads.identity.signingFingerprint).toBe(targetFingerprint);
    expect(
      within(pairedDialog).getByText(
        "This device (dev99999) is now paired and signed in.",
      ),
    ).toBeTruthy();
  } finally {
    pollCapture.restore();
  }
});

test("approves another device from the tray dialog and supports pairing another in sequence", async () => {
  const { getLogs, view } = await renderPairDeviceInRuntime(
    PairDeviceTrayApp,
    0x44,
  );
  const candidate: DevicePairingCandidate = {
    commitmentHex: "b".repeat(64),
    deviceId: "55555555-5555-4555-8555-555555555555",
    encapsulationPublicKey: "encap",
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
    pairingId: "0123456789abcdef0123456789abcdef",
    pairingNonceHex: "fedcba9876543210fedcba9876543210",
    reportedDescriptor: { os: "macOS 15", platform: "desktop" },
    sasCode: "MNOP-6789",
    signingPublicKey: "sign",
  };
  trackSpy(
    spyOn(enginePairingAndDevices, "inspectEngineDevicePairing"),
  ).mockResolvedValue({
    candidate,
    status: "ready",
  });
  const approvePairing = trackSpy(
    spyOn(enginePairingAndDevices, "approveEngineDevicePairing"),
  ).mockResolvedValue({
    deviceId: candidate.deviceId,
    status: "approved",
  });

  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair Device" });
  fireEvent.change(within(dialog).getByLabelText("Pairing code"), {
    target: { value: "tearleads-pair:v1:code" },
  });
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  });
  await waitFor(() => {
    expect(within(dialog).getByText("MNOP-6789")).toBeTruthy();
  });
  expect(within(dialog).getByText(/Expires in/)).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText("Device name (optional)"), {
    target: { value: "  Studio Mac " },
  });

  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Approve Device" }),
    );
  });
  await waitFor(() => {
    expect(within(dialog).getByText("Device paired")).toBeTruthy();
  });
  // The typed name, trimmed, and the reported descriptor reach the engine pairing flow.
  expect(approvePairing.mock.calls[0]?.[3]).toEqual({
    descriptor: { os: "macOS 15", platform: "desktop" },
    label: "Studio Mac",
  });
  expect(getLogs()).toContain("Paired device 55555555");

  // "Pair another device" resets back to code entry for pairing multiple devices.
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Pair another device" }),
  );
  expect(
    (within(dialog).getByLabelText("Pairing code") as HTMLInputElement).value,
  ).toBe("");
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
