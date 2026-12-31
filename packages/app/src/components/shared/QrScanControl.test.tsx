import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { installRecoveryQrCamera } from "../../../test/helpers/identity/recoveryQrCameraTestKit";
import { QrScanControl } from "./QrScanControl";

const COPY = {
  cameraAriaLabel: "Pairing QR camera",
  fallbackAction: "paste the pairing code",
  pointHint: "Point at pairing QR.",
  rejectedMessage: "Not a pairing QR.",
} as const;

const parsePair = (raw: string) => (raw.startsWith("pair:") ? raw : null);

let camera: ReturnType<typeof installRecoveryQrCamera> | undefined;

afterEach(() => {
  cleanup();
  camera?.restore();
  camera = undefined;
});

test("renders custom copy and fallback action when camera is unavailable", async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "mediaDevices",
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: undefined,
  });

  try {
    const view = render(
      <QrScanControl
        copy={COPY}
        disabled={false}
        label="Scan Pairing QR"
        onScan={() => {}}
        parse={parsePair}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Scan Pairing QR" }));

    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain(
        "paste the pairing code",
      );
    });
    expect(view.getByLabelText("Pairing QR camera")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Cancel Scan" }));
    expect(view.getByRole("button", { name: "Scan Pairing QR" })).toBeTruthy();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(navigator, "mediaDevices", originalDescriptor);
    } else {
      Reflect.deleteProperty(navigator, "mediaDevices");
    }
  }
});

test("defaultScanning starts the camera immediately and lets the user cancel or reopen", async () => {
  camera = installRecoveryQrCamera("unrelated QR");
  camera.clearFrame();
  const onScan = mock(() => {});

  const view = render(
    <QrScanControl
      copy={COPY}
      defaultScanning
      disabled={false}
      label="Scan Pairing QR"
      onScan={onScan}
      parse={parsePair}
    />,
  );

  expect(view.getByLabelText("Pairing QR camera")).toBeTruthy();
  await view.findByText("Point at pairing QR.");
  expect(camera.getUserMedia).toHaveBeenCalledTimes(1);

  fireEvent.click(view.getByRole("button", { name: "Cancel Scan" }));
  expect(camera.stopTrack).toHaveBeenCalledTimes(1);
  expect(view.queryByLabelText("Pairing QR camera")).toBeNull();
  expect(view.getByRole("button", { name: "Scan Pairing QR" })).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Scan Pairing QR" }));
  await view.findByText("Point at pairing QR.");
  expect(camera.getUserMedia).toHaveBeenCalledTimes(2);
  expect(onScan).not.toHaveBeenCalled();
});

test("defaultScanning does not start while disabled and does not auto-restart after re-enabling", () => {
  camera = installRecoveryQrCamera("unrelated QR");

  const view = render(
    <QrScanControl
      copy={COPY}
      defaultScanning
      disabled
      label="Scan Pairing QR"
      onScan={() => {}}
      parse={parsePair}
    />,
  );

  expect(view.queryByLabelText("Pairing QR camera")).toBeNull();
  expect(camera.getUserMedia).not.toHaveBeenCalled();

  view.rerender(
    <QrScanControl
      copy={COPY}
      defaultScanning
      disabled={false}
      label="Scan Pairing QR"
      onScan={() => {}}
      parse={parsePair}
    />,
  );
  expect(view.queryByLabelText("Pairing QR camera")).toBeNull();
  expect(camera.getUserMedia).not.toHaveBeenCalled();
});

test("defaultScanning falls back to the trigger button with a neutral hint when camera fails, keeping alert for manual retry", async () => {
  camera = installRecoveryQrCamera("unrelated QR");
  camera.getUserMedia.mockRejectedValue(
    new DOMException("denied", "NotAllowedError"),
  );

  const view = render(
    <QrScanControl
      copy={COPY}
      defaultScanning
      disabled={false}
      label="Scan Pairing QR"
      onScan={() => {}}
      parse={parsePair}
    />,
  );

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Scan Pairing QR" })).toBeTruthy();
  });
  expect(view.queryByLabelText("Pairing QR camera")).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.getByRole("status").textContent).toMatch(
    /Camera access was denied.*paste the pairing code/u,
  );

  fireEvent.click(view.getByRole("button", { name: "Scan Pairing QR" }));
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("Camera access was denied");
  expect(view.getByLabelText("Pairing QR camera")).toBeTruthy();
});
