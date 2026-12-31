import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { DevicePairingCandidate } from "@tearleads/client-sdk";
import * as enginePairingAndDevices from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  cleanupIdentityManagerTestEnvironment,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import "../../../test/helpers/msw/server";
import {
  openPairDeviceDialog,
  renderPairDeviceInRuntime,
} from "../../../test/helpers/identity/pairDeviceTestKit";
import { installRecoveryQrCamera } from "../../../test/helpers/identity/recoveryQrCameraTestKit";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { PairDeviceTrayApp } from "./PairDeviceTrayApp";

const VALID_QR_TOKEN = `tearleads-pair:v1:${"a".repeat(32)}:${"b".repeat(32)}:${"c".repeat(64)}`;

function makeCandidate(
  sasCode: string,
  deviceId: string,
): DevicePairingCandidate {
  return {
    commitmentHex: "c".repeat(64),
    deviceId,
    encapsulationPublicKey: "encap",
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
    pairingId: "a".repeat(32),
    pairingNonceHex: "b".repeat(32),
    reportedDescriptor: { os: "iOS 18", platform: "ios" },
    sasCode,
    signingPublicKey: "sign",
  };
}

function stubSelfPairing(pairingId: string, sasCode: string) {
  spies.push(
    spyOn(
      enginePairingAndDevices,
      "startEngineDevicePairing",
    ).mockResolvedValue({
      pairing: {
        expiresAt: "2026-12-04T12:00:00.000Z",
        pairingId,
        sasCode,
        token: `tearleads-pair:v1:${pairingId}`,
      },
      status: "started",
    }),
    spyOn(
      enginePairingAndDevices,
      "cancelEngineDevicePairing",
    ).mockResolvedValue(undefined),
  );
}

const originalWebSocket = globalThis.WebSocket;
let camera: ReturnType<typeof installRecoveryQrCamera> | undefined;
const spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => Reflect.set(globalThis, "WebSocket", TestWebSocket));
afterEach(async () => {
  camera?.restore();
  camera = undefined;
  while (spies.length > 0) spies.pop()?.mockRestore();
  await cleanupIdentityManagerTestEnvironment();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("starts the camera immediately when opening the tray app and scans a pairing QR code", async () => {
  camera = installRecoveryQrCamera(VALID_QR_TOKEN);
  const candidate = makeCandidate(
    "SCAN-1234",
    "66666666-6666-4666-8666-666666666666",
  );
  const inspectSpy = spyOn(
    enginePairingAndDevices,
    "inspectEngineDevicePairing",
  ).mockResolvedValue({ candidate, status: "ready" });
  spies.push(inspectSpy);

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x51);
  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair Device" });

  expect(
    within(dialog).getByLabelText("Device pairing QR code camera"),
  ).toBeTruthy();

  await waitFor(() => {
    expect(within(dialog).getByText("SCAN-1234")).toBeTruthy();
  });
  expect(inspectSpy).toHaveBeenCalledWith(expect.anything(), VALID_QR_TOKEN);
  expect(camera.getUserMedia).toHaveBeenCalledTimes(1);
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);

  // Returning with Back keeps the entry form open without restarting the camera
  // or immediately re-scanning the QR code that is still in view.
  fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
  expect(within(dialog).getByLabelText("Pairing code")).toBeTruthy();
  expect(
    within(dialog).queryByLabelText("Device pairing QR code camera"),
  ).toBeNull();
  expect(
    within(dialog).getByRole("button", { name: "Scan Pairing QR Code" }),
  ).toBeTruthy();
  expect(camera.getUserMedia).toHaveBeenCalledTimes(1);
  expect(inspectSpy).toHaveBeenCalledTimes(1);
});

test("stops the default camera on cancel, tab switch, and close, and restarts on returning to approve", async () => {
  camera = installRecoveryQrCamera("unrelated");
  camera.clearFrame();
  stubSelfPairing("pairing-cam-1", "CAM1-2345");

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x52);
  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair Device" });

  await within(dialog).findByText(
    "Point your camera at the pairing QR code on your new device.",
  );
  expect(camera.getUserMedia).toHaveBeenCalledTimes(1);

  // Cancel Scan stops the camera and reveals the manual trigger button.
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel Scan" }));
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
  expect(
    within(dialog).getByRole("button", { name: "Scan Pairing QR Code" }),
  ).toBeTruthy();

  // Clicking the trigger starts the camera again.
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Scan Pairing QR Code" }),
  );
  await within(dialog).findByText(
    "Point your camera at the pairing QR code on your new device.",
  );
  expect(camera.getUserMedia).toHaveBeenCalledTimes(2);

  // Switching to "Pair this device" stops the camera.
  fireEvent.click(
    within(dialog).getByRole("tab", { name: "Pair this device" }),
  );
  expect(camera.stopTrack).toHaveBeenCalledTimes(2);
  await within(dialog).findByText("CAM1-2345");

  // Switching back to "Pair another device" starts the camera again.
  fireEvent.click(
    within(dialog).getByRole("tab", { name: "Pair another device" }),
  );
  await within(dialog).findByText(
    "Point your camera at the pairing QR code on your new device.",
  );
  expect(camera.getUserMedia).toHaveBeenCalledTimes(3);

  // Closing the dialog stops the camera cleanly.
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Close Pair Device" }),
  );
  expect(view.queryByRole("dialog")).toBeNull();
  expect(camera.stopTrack).toHaveBeenCalledTimes(3);
});

test("does not start the camera when opening the tray app unauthenticated", async () => {
  camera = installRecoveryQrCamera("unrelated");
  stubSelfPairing("pairing-cam-unauth", "UNAU-1234");

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp);
  await view.findByRole("button", { name: "Pair Device" });
  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair this device" });

  await within(dialog).findByText("UNAU-1234");
  expect(camera.getUserMedia).not.toHaveBeenCalled();
});

test("falls back to the scan button with a neutral hint when auto-started camera fails", async () => {
  camera = installRecoveryQrCamera("unrelated");
  camera.getUserMedia.mockRejectedValue(
    new DOMException("missing", "NotFoundError"),
  );

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x53);
  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair Device" });

  await waitFor(() => {
    expect(
      within(dialog).getByRole("button", { name: "Scan Pairing QR Code" }),
    ).toBeTruthy();
  });
  expect(
    within(dialog).queryByLabelText("Device pairing QR code camera"),
  ).toBeNull();
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(within(dialog).getByText(/No camera was found/u)).toBeTruthy();

  // Explicitly clicking Scan Pairing QR Code retries and surfaces the alert.
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Scan Pairing QR Code" }),
  );
  const alert = await within(dialog).findByRole("alert");
  expect(alert.textContent).toContain("No camera was found");
});

test("restarts the camera automatically after clicking Pair another device from the approved screen", async () => {
  camera = installRecoveryQrCamera(VALID_QR_TOKEN);
  const candidate = makeCandidate(
    "NEXT-9999",
    "77777777-7777-4777-8777-777777777777",
  );
  spies.push(
    spyOn(
      enginePairingAndDevices,
      "inspectEngineDevicePairing",
    ).mockResolvedValue({ candidate, status: "ready" }),
    spyOn(
      enginePairingAndDevices,
      "approveEngineDevicePairing",
    ).mockResolvedValue({ deviceId: candidate.deviceId, status: "approved" }),
  );

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x54);
  openPairDeviceDialog(view);
  const dialog = view.getByRole("dialog", { name: "Pair Device" });

  await within(dialog).findByText("NEXT-9999");
  expect(camera.getUserMedia).toHaveBeenCalledTimes(1);

  camera.clearFrame();
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Approve Device" }),
  );
  await within(dialog).findByText("Device paired");

  fireEvent.click(
    within(dialog).getByRole("button", { name: "Pair another device" }),
  );
  await within(dialog).findByText(
    "Point your camera at the pairing QR code on your new device.",
  );
  expect(camera.getUserMedia).toHaveBeenCalledTimes(2);
});
