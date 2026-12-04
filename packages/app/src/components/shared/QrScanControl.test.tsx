import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QrScanControl } from "./QrScanControl";

afterEach(cleanup);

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
        copy={{
          cameraAriaLabel: "Pairing QR camera",
          fallbackAction: "paste the pairing code",
          pointHint: "Point at pairing QR.",
          rejectedMessage: "Not a pairing QR.",
        }}
        disabled={false}
        label="Scan Pairing QR"
        onScan={() => {}}
        parse={(raw) => (raw.startsWith("pair:") ? raw : null)}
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
