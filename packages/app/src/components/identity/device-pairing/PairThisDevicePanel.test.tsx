import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  type StartDevicePairingOptions,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { AppHostConfigTestWrapper } from "../../../../test/helpers/appHostConfigWrapper";
import * as Identity from "../../../providers/identity/IdentityProvider";
import * as Sdk from "../../../providers/sdk/TearleadsProvider";
import * as BackAction from "../../mini-app/useMiniAppDetailBackAction";
import { PairThisDevicePanel } from "./PairThisDevicePanel";

/** Renders where the app runtime would: under a (web) host config. */
function renderWithHostConfig(ui: ReactElement) {
  return render(ui, { wrapper: AppHostConfigTestWrapper });
}

const PAIRING = {
  expiresAt: "2026-12-04T12:00:00.000Z",
  pairingId: "pairing-1",
  sasCode: "ABCD-EFGH",
  token: "tearleads-pair:v1:token",
} as const;

const restorers: Array<() => void> = [];

beforeEach(() => {
  const back = spyOn(
    BackAction,
    "useMiniAppDetailBackAction",
  ).mockImplementation(() => undefined);
  restorers.push(() => back.mockRestore());
});

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

test("starts pairing, polls until approved, invokes completeDevicePairing once, and calls onPaired", async () => {
  let scheduledPoll: (() => void) | null = null;
  const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
  ) => {
    scheduledPoll = callback;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  const clearIntervalSpy = spyOn(
    globalThis,
    "clearInterval",
  ).mockImplementation(() => undefined);

  const finishDeferred = Promise.withResolvers<{
    deviceId: string;
    signingFingerprint: string;
    status: "paired";
    userId: string;
  }>();
  const completeDevicePairing = mock(() => finishDeferred.promise);
  const cancelPairing = mock(async () => undefined);
  const pollPairing = mock(async () => ({
    signingFingerprint: "a".repeat(64),
    status: "approved" as const,
    userId: "user-1",
  }));
  const startPairing = mock(async (_options?: StartDevicePairingOptions) => ({
    pairing: PAIRING,
    status: "started" as const,
  }));

  let completeFn = completeDevicePairing;
  const identity = spyOn(Identity, "useIdentity").mockImplementation(
    () =>
      ({
        completeDevicePairing: (...args: Parameters<typeof completeFn>) =>
          completeFn(...args),
      }) as unknown as ReturnType<typeof Identity.useIdentity>,
  );
  const sdk = spyOn(Sdk, "useTearleads").mockReturnValue({
    devices: { cancelPairing, pollPairing, startPairing },
  } as unknown as ReturnType<typeof Sdk.useTearleads>);
  restorers.push(
    () => setIntervalSpy.mockRestore(),
    () => clearIntervalSpy.mockRestore(),
    () => identity.mockRestore(),
    () => sdk.mockRestore(),
  );

  const onBack = mock(() => undefined);
  const onPaired = mock(() => undefined);
  const view = renderWithHostConfig(
    <PairThisDevicePanel onBack={onBack} onPaired={onPaired} />,
  );

  await act(async () => {
    await Promise.resolve();
  });
  expect(view.getByText("ABCD-EFGH")).toBeTruthy();
  expect(startPairing).toHaveBeenCalledTimes(1);
  // Outside a native or desktop shell the new device reports a web browser.
  expect(startPairing.mock.calls[0]?.[0]?.descriptor?.platform).toBe("web");

  // Trigger poll approval: panel must ask the user to confirm the approving account
  // BEFORE calling completeDevicePairing.
  await act(async () => {
    scheduledPoll?.();
    await Promise.resolve();
  });
  expect(completeDevicePairing).not.toHaveBeenCalled();
  expect(view.getByText("Confirm account to join")).toBeTruthy();
  expect(view.getByText("Account ID: user-1")).toBeTruthy();

  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: "Pair with this account" }),
    );
    await Promise.resolve();
  });
  expect(completeDevicePairing).toHaveBeenCalledTimes(1);
  // Back button is hidden while completion is in flight.
  expect(view.queryByRole("button", { name: "Back" })).toBeNull();

  // Rerender with a new completeDevicePairing callback identity while completing:
  // startedRequestRef must prevent a duplicate finishPairing call.
  completeFn = mock(() => finishDeferred.promise);
  view.rerender(<PairThisDevicePanel onBack={onBack} onPaired={onPaired} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(completeFn).not.toHaveBeenCalled();

  await act(async () => {
    finishDeferred.resolve({
      deviceId: "dev-2",
      signingFingerprint: "a".repeat(64),
      status: "paired",
      userId: "user-1",
    });
    await Promise.resolve();
  });
  expect(onPaired).toHaveBeenCalledTimes(1);
  expect(cancelPairing).not.toHaveBeenCalled();
});

test("prompts for a two-factor code when finishPairing throws TwoFactorLoginError and retries with it", async () => {
  let scheduledPoll: (() => void) | null = null;
  const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
  ) => {
    scheduledPoll = callback;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  const clearIntervalSpy = spyOn(
    globalThis,
    "clearInterval",
  ).mockImplementation(() => undefined);

  let attempt = 0;
  const completeDevicePairing = mock(
    async (_pairingId: string, _fp: string, options?: unknown) => {
      attempt += 1;
      if (attempt === 1) throw new TwoFactorLoginError("two_factor_required");
      expect(options).toEqual({
        twoFactor: { code: "654321", method: "totp", rememberDevice: false },
      });
      return {
        deviceId: "dev-2fa",
        signingFingerprint: "a".repeat(64),
        status: "paired" as const,
        userId: "user-1",
      };
    },
  );
  const identity = spyOn(Identity, "useIdentity").mockReturnValue({
    completeDevicePairing,
  } as unknown as ReturnType<typeof Identity.useIdentity>);
  const sdk = spyOn(Sdk, "useTearleads").mockReturnValue({
    devices: {
      cancelPairing: mock(async () => undefined),
      pollPairing: mock(async () => ({
        signingFingerprint: "a".repeat(64),
        status: "approved" as const,
        userId: "user-1",
      })),
      startPairing: mock(async () => ({
        pairing: PAIRING,
        status: "started" as const,
      })),
    },
  } as unknown as ReturnType<typeof Sdk.useTearleads>);
  restorers.push(
    () => setIntervalSpy.mockRestore(),
    () => clearIntervalSpy.mockRestore(),
    () => identity.mockRestore(),
    () => sdk.mockRestore(),
  );

  const onPaired = mock(() => undefined);
  const view = renderWithHostConfig(
    <PairThisDevicePanel onBack={() => undefined} onPaired={onPaired} />,
  );

  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    scheduledPoll?.();
    await Promise.resolve();
  });
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: "Pair with this account" }),
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(view.getByText("Verify two-factor code")).toBeTruthy();

  const input = view.getByPlaceholderText("123456");
  fireEvent.change(input, { target: { value: "654321" } });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Verify" }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(completeDevicePairing).toHaveBeenCalledTimes(2);
  expect(onPaired).toHaveBeenCalledTimes(1);
});

test("cancels active pairing on Back and unmount, and retries after a start failure", async () => {
  let startAttempt = 0;
  const startPairing = mock(async () => {
    startAttempt += 1;
    if (startAttempt === 1) {
      return { reason: "Network offline", status: "unavailable" as const };
    }
    return { pairing: PAIRING, status: "started" as const };
  });
  const cancelPairing = mock(async () => undefined);
  const identity = spyOn(Identity, "useIdentity").mockReturnValue({
    completeDevicePairing: mock(async () => ({
      reason: "unexpected",
      status: "unavailable" as const,
    })),
  } as unknown as ReturnType<typeof Identity.useIdentity>);
  const sdk = spyOn(Sdk, "useTearleads").mockReturnValue({
    devices: {
      cancelPairing,
      pollPairing: mock(async () => ({
        expiresAt: PAIRING.expiresAt,
        status: "pending" as const,
      })),
      startPairing,
    },
  } as unknown as ReturnType<typeof Sdk.useTearleads>);
  restorers.push(
    () => identity.mockRestore(),
    () => sdk.mockRestore(),
  );

  const onBack = mock(() => undefined);
  const view = renderWithHostConfig(
    <PairThisDevicePanel onBack={onBack} onPaired={() => undefined} />,
  );

  await act(async () => {
    await Promise.resolve();
  });
  expect(view.getByText("Could not pair this device")).toBeTruthy();

  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Generate new code" }));
    await Promise.resolve();
  });
  expect(view.getByText("ABCD-EFGH")).toBeTruthy();
  expect(startPairing).toHaveBeenCalledTimes(2);

  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Back" }));
    await Promise.resolve();
  });
  expect(cancelPairing).toHaveBeenCalledWith("pairing-1");
  expect(onBack).toHaveBeenCalledTimes(1);

  // Unmounting while a pairing session is active also cancels it.
  cancelPairing.mockClear();
  const second = renderWithHostConfig(
    <PairThisDevicePanel onBack={onBack} onPaired={() => undefined} />,
  );
  await act(async () => {
    await Promise.resolve();
  });
  second.unmount();
  expect(cancelPairing).toHaveBeenCalledWith("pairing-1");
});

test("forwards allowIdentitySwitch, shows readable pairing code, and disables confirming the already-signed-in account", async () => {
  let scheduledPoll: (() => void) | null = null;
  const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
  ) => {
    scheduledPoll = callback;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  const clearIntervalSpy = spyOn(
    globalThis,
    "clearInterval",
  ).mockImplementation(() => undefined);

  const completeDevicePairing = mock(async () => ({
    deviceId: "dev-switched",
    signingFingerprint: "a".repeat(64),
    status: "paired" as const,
    userId: "user-2",
  }));
  const identity = spyOn(Identity, "useIdentity").mockReturnValue({
    completeDevicePairing,
    localIdentitySwitchingAvailable: true,
    signingFingerprint: "9".repeat(64),
  } as unknown as ReturnType<typeof Identity.useIdentity>);
  const sdk = spyOn(Sdk, "useTearleads").mockReturnValue({
    devices: {
      cancelPairing: mock(async () => undefined),
      pollPairing: mock(async () => ({
        signingFingerprint: "a".repeat(64),
        status: "approved" as const,
        userId: "user-2",
      })),
      startPairing: mock(async () => ({
        pairing: PAIRING,
        status: "started" as const,
      })),
    },
  } as unknown as ReturnType<typeof Sdk.useTearleads>);
  restorers.push(
    () => setIntervalSpy.mockRestore(),
    () => clearIntervalSpy.mockRestore(),
    () => identity.mockRestore(),
    () => sdk.mockRestore(),
  );

  const onPaired = mock(() => undefined);
  const view = renderWithHostConfig(
    <PairThisDevicePanel
      allowIdentitySwitch
      cancelLabel="Close"
      currentSessionAuthenticated
      embedded
      onBack={() => undefined}
      onPaired={onPaired}
      registerBackAction={false}
    />,
  );

  await act(async () => {
    await Promise.resolve();
  });
  const codeInput = view.getByLabelText(
    "This device's pairing code",
  ) as HTMLInputElement;
  expect(codeInput.value).toBe(PAIRING.token);
  expect(
    view.getByText(/Your current identity stays saved in Identity Manager/),
  ).toBeTruthy();

  await act(async () => {
    scheduledPoll?.();
    await Promise.resolve();
  });
  expect(view.getByText("Verification code: ABCD-EFGH")).toBeTruthy();

  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: "Pair with this account" }),
    );
    await Promise.resolve();
  });
  expect(completeDevicePairing).toHaveBeenCalledWith(
    "pairing-1",
    "a".repeat(64),
    { switchActiveIdentity: true },
  );
  expect(onPaired).toHaveBeenCalledWith({
    deviceId: "dev-switched",
    signingFingerprint: "a".repeat(64),
    userId: "user-2",
  });
  view.unmount();

  // When already signed into the approving account, confirming is disabled.
  identity.mockReturnValue({
    completeDevicePairing,
    localIdentitySwitchingAvailable: true,
    signingFingerprint: "a".repeat(64),
  } as unknown as ReturnType<typeof Identity.useIdentity>);
  const sameAccountView = renderWithHostConfig(
    <PairThisDevicePanel
      allowIdentitySwitch
      cancelLabel="Close"
      currentSessionAuthenticated
      embedded
      onBack={() => undefined}
      onPaired={() => undefined}
      registerBackAction={false}
    />,
  );
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    scheduledPoll?.();
    await Promise.resolve();
  });
  expect(
    sameAccountView.getByText(
      "This device is already signed into this account.",
    ),
  ).toBeTruthy();
  expect(
    (
      sameAccountView.getByRole("button", {
        name: "Pair with this account",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});
