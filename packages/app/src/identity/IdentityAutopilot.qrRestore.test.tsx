import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { installRecoveryQrCamera } from "../../test/helpers/identity/recoveryQrCameraTestKit";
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
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/pane/paneTestUtils";
import type { AppHostConfig } from "../host/AppHostConfig";

let restoreCamera: (() => void) | undefined;
afterEach(async () => {
  restoreCamera?.();
  restoreCamera = undefined;
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

/** Starts a new device and chooses to restore an identity on it. */
async function openRestore(overrides: Partial<AppHostConfig> = {}) {
  useTestApiAppHandlers();
  const device = renderLifecyclePane(
    createTestHostConfig({
      autoProvisionIdentity: true,
      promptAccountName: true,
    }).withOverrides(overrides),
  );
  const recovery = within(device.pane);
  fireEvent.click(
    await recovery.findByRole("button", { name: "Restore identity" }),
  );
  return { device, passphrase: createIdentitySeedPhrase(), recovery };
}

/** Opens the scanner in front of a camera that sees this code. */
function scan(recovery: ReturnType<typeof within>, code: string) {
  const camera = installRecoveryQrCamera(code);
  restoreCamera = camera.restore;
  fireEvent.click(
    recovery.getByRole("button", { name: "Restore from QR code" }),
  );
  return camera;
}

test(
  "onboarding restores from a recovery QR code read by the browser camera",
  async () => {
    const { device, passphrase, recovery } = await openRestore();
    const camera = scan(recovery, "unrelated QR");
    // A code that is not a recovery key keeps the camera open and restores
    // nothing.
    await recovery.findByText(/does not contain a valid recovery key/u);
    expect(recovery.getByLabelText("Recovery QR code camera")).toBeTruthy();
    expect(device.sdk().identity.signingKeyPair).toBeNull();

    // The printed and displayed codes carry the key uppercased.
    camera.setCode(passphrase.toUpperCase());
    await waitFor(
      () => expect(device.sdk().identity.seedPhrase).toBe(passphrase),
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(camera.stopTrack).toHaveBeenCalledTimes(1);
    expect(camera.getUserMedia).toHaveBeenCalledTimes(1);
    await unmountLifecyclePane(device);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "a valid recovery QR whose restore fails reports it and offers the scan again",
  async () => {
    const { device, passphrase, recovery } = await openRestore();
    // Onboarding installs the restored key package through the SDK identity.
    using importKeyPackage = spyOn(
      device.sdk().identity,
      "importKeyPackage",
    ).mockImplementationOnce(async () => {
      throw new Error("Import failed");
    });
    const camera = scan(recovery, passphrase.toUpperCase());
    const alert = await recovery.findByRole("alert", undefined, {
      timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
    });
    expect(alert.textContent).toContain("Could not restore your identity");
    expect(importKeyPackage).toHaveBeenCalledTimes(1);
    expect(camera.stopTrack).toHaveBeenCalledTimes(1);
    expect(device.sdk().identity.signingKeyPair).toBeNull();
    expect(
      recovery.getByRole("button", { name: "Restore from QR code" }),
    ).toBeTruthy();
    expect(recovery.queryByLabelText("Recovery QR code camera")).toBeNull();
    await unmountLifecyclePane(device);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "a native shell's photo scanner does not replace the live camera for recovery QR",
  async () => {
    const capturePhoto = mock(async () => null);
    const { device, passphrase, recovery } = await openRestore({
      createScanner: () => ({ capturePhoto }),
    });
    const camera = scan(recovery, passphrase.toUpperCase());
    await waitFor(
      () => expect(device.sdk().identity.seedPhrase).toBe(passphrase),
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    // Live frames stay in memory; no photo or temporary file is captured.
    expect(camera.getUserMedia).toHaveBeenCalledTimes(1);
    expect(camera.stopTrack).toHaveBeenCalledTimes(1);
    expect(capturePhoto).not.toHaveBeenCalled();
    await unmountLifecyclePane(device);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
