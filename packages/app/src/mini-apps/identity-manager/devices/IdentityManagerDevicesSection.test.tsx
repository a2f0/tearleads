import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  DevicePairingCandidate,
  Tearleads,
  UserDeviceDescriptor,
  UserDeviceSummary,
} from "@tearleads/client-sdk";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../../test/helpers/identity/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { IdentityManagerDevicesSection } from "./IdentityManagerDevicesSection";

const TEST_HOST_CONFIG = createIdentityManagerHostConfig();

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("lists devices, supports inline rename, remove confirmation, and pairing approval dialog", async () => {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);

  const devices: UserDeviceSummary[] = [
    {
      addedAt: "2026-12-04T01:00:00.000Z",
      descriptor: { os: "macOS 15", platform: "desktop" },
      deviceId: "11111111-1111-4111-8111-111111111111",
      isThisInstall: true,
      label: "MacBook Pro",
    },
    {
      addedAt: "2026-12-04T02:00:00.000Z",
      descriptor: null,
      deviceId: "22222222-2222-4222-8222-222222222222",
      isThisInstall: false,
      label: null,
    },
  ];
  const candidate: DevicePairingCandidate = {
    commitmentHex: "a".repeat(64),
    deviceId: "33333333-3333-4333-8333-333333333333",
    encapsulationPublicKey: "encap",
    expiresAt: "2026-12-04T05:00:00.000Z",
    pairingId: "0123456789abcdef0123456789abcdef",
    pairingNonceHex: "fedcba9876543210fedcba9876543210",
    reportedDescriptor: { os: "iPadOS", platform: "ios" },
    sasCode: "WXYZ-2345",
    signingPublicKey: "sign",
  };
  const renamed: Array<{ deviceId: string; label: string | null }> = [];
  const removed: string[] = [];
  const approvedLabels: Array<string | null | undefined> = [];
  const approvedDescriptors: Array<UserDeviceDescriptor | null | undefined> =
    [];
  const tearleadsRef: { current: Tearleads | null } = { current: null };

  try {
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={TEST_HOST_CONFIG}
        onTearleadsReady={(sdk) => {
          tearleadsRef.current = sdk;
          spyOn(sdk, "requestWebSocketTicket").mockResolvedValue(null);
          spyOn(sdk.devices, "list").mockImplementation(async () => [
            ...devices,
          ]);
          spyOn(sdk.devices, "rename").mockImplementation(
            async (deviceId, label) => {
              renamed.push({ deviceId, label });
              const idx = devices.findIndex((d) => d.deviceId === deviceId);
              const existing = devices[idx];
              if (existing) devices[idx] = { ...existing, label };
              return { label, status: "renamed" };
            },
          );
          spyOn(sdk.devices, "remove").mockImplementation(async (deviceId) => {
            removed.push(deviceId);
            const idx = devices.findIndex((d) => d.deviceId === deviceId);
            if (idx !== -1) devices.splice(idx, 1);
            return { status: "removed", thisInstall: false };
          });
          spyOn(sdk.devices, "inspectPairing").mockResolvedValue({
            candidate,
            status: "ready",
          });
          spyOn(sdk.devices, "approvePairing").mockImplementation(
            async (target, options) => {
              approvedLabels.push(options?.label);
              approvedDescriptors.push(options?.descriptor);
              devices.push({
                addedAt: "2026-12-04T03:00:00.000Z",
                descriptor: options?.descriptor ?? null,
                deviceId: target.deviceId,
                isThisInstall: false,
                label: options?.label ?? null,
              });
              return { deviceId: target.deviceId, status: "approved" };
            },
          );
        }}
      >
        <IdentityManagerDevicesSection />
      </IdentityManagerTestRuntime>,
    );

    await waitFor(() => {
      expect(view.getByText("MacBook Pro")).toBeTruthy();
    });
    expect(view.getByText("This device")).toBeTruthy();
    expect(view.getByText("Desktop app · macOS 15")).toBeTruthy();
    expect(view.getByText("Device 22222222")).toBeTruthy();

    // Rename the second device.
    const renameButtons = view.getAllByRole("button", { name: "Rename" });
    const secondRename = renameButtons[1];
    if (!secondRename) throw new Error("expected second rename button");
    fireEvent.click(secondRename);
    fireEvent.change(view.getByLabelText("Device name"), {
      target: { value: "Work Phone" },
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => {
      expect(view.getByText("Work Phone")).toBeTruthy();
    });
    expect(renamed).toEqual([
      {
        deviceId: "22222222-2222-4222-8222-222222222222",
        label: "Work Phone",
      },
    ]);

    // Remove the second device via confirmation dialog.
    const removeButtons = view.getAllByRole("button", { name: "Remove" });
    const secondRemove = removeButtons[1];
    if (!secondRemove) throw new Error("expected second remove button");
    fireEvent.click(secondRemove);
    expect(view.getByRole("dialog")).toBeTruthy();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Remove Device" }));
    });
    await waitFor(() => {
      expect(view.queryByText("Work Phone")).toBeNull();
    });
    expect(removed).toEqual(["22222222-2222-4222-8222-222222222222"]);

    // Open Pair a new device dialog and complete SAS confirmation + approval.
    fireEvent.click(view.getByRole("button", { name: "Pair a new device" }));
    fireEvent.change(view.getByLabelText("Pairing code"), {
      target: { value: "tearleads-pair:v1:code" },
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Continue" }));
    });
    await waitFor(() => {
      expect(view.getByText("WXYZ-2345")).toBeTruthy();
    });
    fireEvent.change(view.getByLabelText("Device name (optional)"), {
      target: { value: "iPad Mini" },
    });
    // The prompt prefills what the new device reported; the user corrects it.
    const platform = view.getByLabelText("Platform");
    const os = view.getByLabelText("Operating system (optional)");
    expect((platform as HTMLSelectElement).value).toBe("ios");
    expect((os as HTMLInputElement).value).toBe("iPadOS");
    expect(view.getByText(/The new device reported this/)).toBeTruthy();
    // The bound is 64 UTF-8 bytes: thirty CJK characters are 90 of them.
    const approve = view.getByRole("button", { name: "Approve Device" });
    fireEvent.change(os, { target: { value: "\u6f22".repeat(30) } });
    expect(view.getByRole("alert").textContent).toContain(
      "The operating system is too long",
    );
    expect(os.getAttribute("aria-invalid")).toBe("true");
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(os, { target: { value: "iPad\u202eOS" } });
    expect(view.getByRole("alert").textContent).toContain(
      "invisible formatting characters",
    );
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(os, { target: { value: "  iPadOS 19  " } });
    expect(view.queryByRole("alert")).toBeNull();
    expect((approve as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Approve Device" }));
    });
    await waitFor(() => {
      expect(view.getByText("Device paired")).toBeTruthy();
    });
    expect(approvedLabels).toEqual(["iPad Mini"]);
    expect(approvedDescriptors).toEqual([{ os: "iPadOS 19", platform: "ios" }]);
    fireEvent.click(view.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(view.getByText("iPad Mini")).toBeTruthy();
    });
    expect(view.getByText("iPhone or iPad app · iPadOS 19")).toBeTruthy();

    // committed_not_delivered surfaces guidance and still refreshes the devices list.
    const sdk = tearleadsRef.current;
    if (!sdk) throw new Error("expected tearleads");
    const undelivered = spyOn(
      sdk.devices,
      "approvePairing",
    ).mockResolvedValueOnce({
      deviceId: candidate.deviceId,
      status: "committed_not_delivered",
    });
    fireEvent.click(view.getByRole("button", { name: "Pair a new device" }));
    fireEvent.change(view.getByLabelText("Pairing code"), {
      target: { value: "tearleads-pair:v1:code" },
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Continue" }));
    });
    await waitFor(() => {
      expect(view.getByText("WXYZ-2345")).toBeTruthy();
    });
    // A fresh dialog prefills the report again rather than the last edit, and
    // clearing the platform approves with no descriptor.
    expect(
      (view.getByLabelText("Operating system (optional)") as HTMLInputElement)
        .value,
    ).toBe("iPadOS");
    fireEvent.change(view.getByLabelText("Platform"), {
      target: { value: "" },
    });
    expect(
      (view.getByLabelText("Operating system (optional)") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Approve Device" }));
    });
    expect(undelivered.mock.calls.at(-1)?.[1]?.descriptor).toBeNull();
    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain(
        "Remove that device in Devices and start again",
      );
    });
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("edits a device's platform, refusing one it cannot seal, and clears it", async () => {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const devices: UserDeviceSummary[] = [
    {
      addedAt: "2026-12-04T01:00:00.000Z",
      descriptor: { os: "macOS", platform: "web" },
      deviceId: "44444444-4444-4444-8444-444444444444",
      isThisInstall: false,
      label: "iPad",
    },
  ];
  const updates: Array<UserDeviceDescriptor | null> = [];
  try {
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={TEST_HOST_CONFIG}
        onTearleadsReady={(sdk) => {
          spyOn(sdk, "requestWebSocketTicket").mockResolvedValue(null);
          spyOn(sdk.devices, "list").mockImplementation(async () => [
            ...devices,
          ]);
          spyOn(sdk.devices, "updateDescriptor").mockImplementation(
            async (deviceId, descriptor) => {
              updates.push(descriptor);
              const index = devices.findIndex((d) => d.deviceId === deviceId);
              const existing = devices[index];
              if (existing) devices[index] = { ...existing, descriptor };
              return { descriptor, status: "updated" };
            },
          );
        }}
      >
        <IdentityManagerDevicesSection />
      </IdentityManagerTestRuntime>,
    );
    await waitFor(() => {
      expect(view.getByText("Web browser · macOS")).toBeTruthy();
    });

    // Safari on an iPad registers as a Mac; the user corrects it.
    fireEvent.click(view.getByRole("button", { name: "Edit platform" }));
    const platform = view.getByLabelText("Platform") as HTMLSelectElement;
    const os = view.getByLabelText(
      "Operating system (optional)",
    ) as HTMLInputElement;
    expect([platform.value, os.value]).toEqual(["web", "macOS"]);
    // Saving what is already sealed would only add a chain version.
    expect(
      (view.getByRole("button", { name: "Save" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.change(platform, { target: { value: "ios" } });
    fireEvent.change(os, { target: { value: "iPad\u200bOS" } });
    const save = view.getByRole("button", { name: "Save" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(view.getByRole("alert").textContent).toContain(
      "invisible formatting characters",
    );
    fireEvent.change(os, { target: { value: " iPadOS 19 " } });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => {
      expect(view.getByText("iPhone or iPad app · iPadOS 19")).toBeTruthy();
    });
    expect(updates).toEqual([{ os: "iPadOS 19", platform: "ios" }]);

    // Cancelling changes nothing; "Not specified" clears the descriptor.
    fireEvent.click(view.getByRole("button", { name: "Edit platform" }));
    fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    expect(view.queryByLabelText("Platform")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Edit platform" }));
    fireEvent.change(view.getByLabelText("Platform"), {
      target: { value: "" },
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => {
      expect(view.queryByText(/iPadOS 19/)).toBeNull();
    });
    expect(updates).toEqual([{ os: "iPadOS 19", platform: "ios" }, null]);
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("saves a device's platform once per submit and says why a save failed", async () => {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const device: UserDeviceSummary = {
    addedAt: "2026-12-04T01:00:00.000Z",
    descriptor: null,
    deviceId: "55555555-5555-4555-8555-555555555555",
    isThisInstall: false,
    label: "Old laptop",
  };
  let finishSave: (outcome: { readonly status: "not_active" }) => void = () =>
    undefined;
  const saved: Array<UserDeviceDescriptor | null> = [];
  try {
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={TEST_HOST_CONFIG}
        onTearleadsReady={(sdk) => {
          spyOn(sdk, "requestWebSocketTicket").mockResolvedValue(null);
          spyOn(sdk.devices, "list").mockResolvedValue([device]);
          spyOn(sdk.devices, "updateDescriptor").mockImplementation(
            (_deviceId, descriptor) => {
              saved.push(descriptor);
              return new Promise((resolve) => {
                finishSave = resolve;
              });
            },
          );
        }}
      >
        <IdentityManagerDevicesSection />
      </IdentityManagerTestRuntime>,
    );
    await waitFor(() => {
      expect(view.getByText("Old laptop")).toBeTruthy();
    });
    fireEvent.click(view.getByRole("button", { name: "Edit platform" }));
    const platform = view.getByLabelText("Platform") as HTMLSelectElement;
    fireEvent.change(platform, { target: { value: "desktop" } });
    expect(platform.value).toBe("desktop");
    const form = view.getByRole("button", { name: "Save" }).closest("form");
    if (!form) throw new Error("the platform form renders");

    // Two submits before React renders the first: one save.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => {
      expect(saved).toEqual([{ os: null, platform: "desktop" }]);
    });
    await act(async () => {
      finishSave({ status: "not_active" });
    });
    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain(
        "That device is no longer active.",
      );
    });
    expect(saved).toHaveLength(1);
    expect(view.queryByLabelText("Platform")).toBeNull();
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("refreshing a list that is already shown spins its button", async () => {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const device: UserDeviceSummary = {
    addedAt: "2026-12-04T01:00:00.000Z",
    descriptor: null,
    deviceId: "11111111-1111-4111-8111-111111111111",
    isThisInstall: true,
    label: "MacBook Pro",
  };
  let held: PromiseWithResolvers<UserDeviceSummary[]> | null = null;
  try {
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={TEST_HOST_CONFIG}
        onTearleadsReady={(sdk) => {
          spyOn(sdk, "requestWebSocketTicket").mockResolvedValue(null);
          spyOn(sdk.devices, "list").mockImplementation(
            () => held?.promise ?? Promise.resolve([device]),
          );
        }}
      >
        <IdentityManagerDevicesSection />
      </IdentityManagerTestRuntime>,
    );
    await view.findByText("MacBook Pro");
    const refresh = view.getByRole("button", {
      name: "Refresh",
    }) as HTMLButtonElement;
    await waitFor(() => expect(refresh.disabled).toBe(false));

    held = Promise.withResolvers<UserDeviceSummary[]>();
    fireEvent.click(refresh);
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(refresh.disabled).toBe(true);
    expect(view.getByText("MacBook Pro")).toBeTruthy();

    await act(async () => held?.resolve([device]));
    await waitFor(() => expect(refresh.disabled).toBe(false));
    expect(refresh.getAttribute("aria-busy")).not.toBe("true");
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});
