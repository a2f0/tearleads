import { expect, test } from "bun:test";
import { act, fireEvent, waitFor } from "@testing-library/react";
import encodeQR from "qr";
import {
  acknowledgeDisclosure,
  importTestSeedPhrase,
  renderRecoveryKeyView,
  testSeedPhrase,
} from "../../../../test/helpers/identity/recoveryKeyTestKit";
import { installRecoveryQrCamera } from "../../../../test/helpers/identity/recoveryQrCameraTestKit";
import { isolateIdentityRuntime } from "../../../../test/helpers/identity/renderInIdentityRuntime";

const restores = isolateIdentityRuntime();

/** Points the device at a camera that sees this code. */
function startCamera(code: string) {
  const camera = installRecoveryQrCamera(code);
  restores.push(camera.restore);
  return camera;
}

/** Shows the key as a QR code. */
function revealQr(view: Parameters<typeof acknowledgeDisclosure>[0]) {
  acknowledgeDisclosure(view, "QR Code for Recovery Key");
  fireEvent.click(view.getByRole("button", { name: "Show QR Code" }));
}

test("QR disclosure is acknowledged, contains only the key, and can be hidden", async () => {
  const { seedPhrase, view } = await renderRecoveryKeyView(0x12);
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  fireEvent.click(
    view.getByRole("button", { name: "QR Code for Recovery Key" }),
  );
  expect(
    (view.getByRole("button", { name: "Show QR Code" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  revealQr(view);
  const image = await view.findByAltText("Recovery key QR code");
  const source = image.getAttribute("src") ?? "";
  expect(decodeURIComponent(source.slice("data:image/svg+xml,".length))).toBe(
    encodeQR(seedPhrase.toUpperCase(), "svg", { border: 4, ecc: "medium" }),
  );
  acknowledgeDisclosure(view, "View Recovery Key");
  fireEvent.click(view.getByRole("button", { name: "Show Passphrase" }));
  expect(view.getByDisplayValue(seedPhrase)).toBeTruthy();
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();
  // Each toggle hides only what it revealed.
  fireEvent.click(view.getByRole("button", { name: "Hide Recovery Key" }));
  expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Hide QR Code" }));
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
});

test("switching identities or leaving Backup revokes QR disclosure", async () => {
  const { tearleads, view } = await renderRecoveryKeyView(0x13);
  revealQr(view);
  fireEvent.click(view.getByRole("tab", { name: "Recovery" }));
  fireEvent.click(view.getByRole("tab", { name: "Backup" }));
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  revealQr(view);
  await importTestSeedPhrase(tearleads, 0x14);
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
});

test("scanning validates the QR and restores through the existing login flow", async () => {
  const { seedPhrase, tearleads, view } = await renderRecoveryKeyView(0x15);
  const incoming = testSeedPhrase(0x16);
  const camera = startCamera("https://example.com/not-a-recovery-key");
  fireEvent.click(view.getByRole("tab", { name: "Recovery" }));
  expect(camera.getUserMedia).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Scan QR Code" }));
  await view.findByText(/does not contain a valid recovery key/u);
  expect(tearleads.identity.seedPhrase).toBe(seedPhrase);
  expect(
    (view.getByLabelText("Restore passphrase") as HTMLTextAreaElement).value,
  ).toBe("");
  camera.setCode(incoming.toUpperCase().replaceAll(" ", "  "));
  await waitFor(() =>
    expect(
      (view.getByLabelText("Restore passphrase") as HTMLTextAreaElement).value,
    ).toBe(incoming),
  );
  expect(tearleads.identity.seedPhrase).toBe(seedPhrase);
  expect(view.queryByLabelText("Recovery QR code camera")).toBeNull();
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
  fireEvent.click(
    view.getByRole("button", { name: "Restore from Passphrase" }),
  );
  await view.findByText("Recovery key restored.");
  expect(tearleads.identity.seedPhrase).toBe(incoming);
  expect(tearleads.session.isAuthenticated).toBe(true);
});

test("cancelling and changing tabs release the camera", async () => {
  const { view } = await renderRecoveryKeyView(0x17);
  const camera = startCamera("unrelated QR");
  fireEvent.click(view.getByRole("tab", { name: "Recovery" }));
  fireEvent.click(view.getByRole("button", { name: "Scan QR Code" }));
  await view.findByText(/does not contain a valid recovery key/u);
  fireEvent.click(view.getByRole("button", { name: "Cancel Scan" }));
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByRole("button", { name: "Scan QR Code" }));
  await view.findByText(/does not contain a valid recovery key/u);
  fireEvent.click(view.getByRole("tab", { name: "Backup" }));
  expect(camera.stopTrack).toHaveBeenCalledTimes(2);
});

test("clearing a scanned phrase or leaving Recovery removes staged recovery feedback", async () => {
  const { seedPhrase, view } = await renderRecoveryKeyView(0x18);
  startCamera(seedPhrase);
  fireEvent.click(view.getByRole("tab", { name: "Recovery" }));
  fireEvent.click(view.getByRole("button", { name: "Scan QR Code" }));
  await view.findByText(/Choose Restore from Passphrase/u);
  fireEvent.change(view.getByLabelText("Restore passphrase"), {
    target: { value: "" },
  });
  expect(view.queryByText(/Choose Restore from Passphrase/u)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Scan QR Code" }));
  await view.findByText(/Choose Restore from Passphrase/u);
  fireEvent.click(view.getByRole("tab", { name: "Backup" }));
  fireEvent.click(view.getByRole("tab", { name: "Recovery" }));
  expect(
    (view.getByLabelText("Restore passphrase") as HTMLTextAreaElement).value,
  ).toBe("");
  expect(view.queryByText(/Choose Restore from Passphrase/u)).toBeNull();
});

test("losing and restoring the seed for the same identity revokes QR disclosure", async () => {
  const { tearleads, view } = await renderRecoveryKeyView(0x19);
  const keyPackage = await tearleads.identity.exportKeyPackage();
  revealQr(view);
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();
  if (keyPackage.version !== 1) throw new Error("Expected v1 key package.");
  await act(async () => {
    await tearleads.identity.importKeyPackage({
      ...keyPackage,
      seedPhrase: undefined,
    });
  });
  expect(tearleads.identity.signingFingerprint).toBe(
    keyPackage.signingFingerprint,
  );
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  await act(async () => {
    await tearleads.identity.importKeyPackage(keyPackage);
  });
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
});

test("losing the seed revokes a pending QR acknowledgement", async () => {
  const { tearleads, view } = await renderRecoveryKeyView(0x21);
  const keyPackage = await tearleads.identity.exportKeyPackage();
  if (keyPackage.version !== 1) throw new Error("Expected v1 key package.");
  acknowledgeDisclosure(view, "QR Code for Recovery Key");
  await act(async () => {
    await tearleads.identity.importKeyPackage({
      ...keyPackage,
      seedPhrase: undefined,
    });
  });
  expect(view.queryByRole("dialog")).toBeNull();
  await act(async () => {
    await tearleads.identity.importKeyPackage(keyPackage);
  });
  fireEvent.click(
    view.getByRole("button", { name: "QR Code for Recovery Key" }),
  );
  expect(
    (view.getByRole("button", { name: "Show QR Code" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test.each(["visibilitychange", "pagehide"])(
  "%s hides a revealed QR and requires a new acknowledgement on return",
  async (event) => {
    const { view } = await renderRecoveryKeyView(0x22);
    revealQr(view);
    expect(view.getByAltText("Recovery key QR code")).toBeTruthy();
    fireEvent.click(view.getByRole("tab", { name: "Backup" }));
    expect(view.getByAltText("Recovery key QR code")).toBeTruthy();
    const visibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    try {
      if (event === "visibilitychange") {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        fireEvent(document, new Event(event));
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        fireEvent(document, new Event(event));
      } else {
        fireEvent(window, new Event(event));
        fireEvent(window, new Event("pageshow"));
      }
      expect(view.queryByAltText("Recovery key QR code")).toBeNull();
      fireEvent.click(
        view.getByRole("button", { name: "QR Code for Recovery Key" }),
      );
      expect(
        (
          view.getByRole("button", {
            name: "Show QR Code",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
    } finally {
      if (visibility)
        Object.defineProperty(document, "visibilityState", visibility);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  },
);
