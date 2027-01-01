import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  type StartDevicePairingOptions,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { AppHostConfigTestWrapper } from "../../../../test/helpers/appHostConfigWrapper";
import { capturePairingPollInterval } from "../../../../test/helpers/identity/pairingPollInterval";
import * as Identity from "../../../providers/identity/IdentityProvider";
import * as Sdk from "../../../providers/sdk/TearleadsProvider";
import * as BackAction from "../../mini-app/useMiniAppDetailBackAction";
import { PairThisDevicePanel } from "./PairThisDevicePanel";

const PAIRING = {
  expiresAt: "2026-12-04T12:00:00.000Z",
  pairingId: "pairing-1",
  sasCode: "ABCD-EFGH",
  token: "tearleads-pair:v1:token",
} as const;

/** Of the account whose device approves. */
const ACCOUNT_FINGERPRINT = "a".repeat(64);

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

/** What pairing with this user's account returns. */
function pairedWith(userId: string, deviceId: string) {
  return {
    deviceId,
    signingFingerprint: ACCOUNT_FINGERPRINT,
    status: "paired" as const,
    userId,
  };
}

/** Lets the panel handle what `action` did, and the answers it asked for. */
async function settle(action: () => void = () => undefined) {
  await act(async () => {
    action();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/**
 * Replaces the identity and the pairing service behind the panel. The service
 * starts a pairing at once, and the next poll finds it approved by `userId`.
 */
function mockPairing(identity: object, userId = "user-1") {
  const cancelPairing = mock(async () => undefined);
  const startPairing = mock(async (_options?: StartDevicePairingOptions) => ({
    pairing: PAIRING,
    status: "started" as const,
  }));
  const pollPairing = async () => ({
    signingFingerprint: ACCOUNT_FINGERPRINT,
    status: "approved" as const,
    userId,
  });
  const interval = capturePairingPollInterval();
  const useIdentity = spyOn(Identity, "useIdentity");
  const useTearleads = spyOn(Sdk, "useTearleads").mockReturnValue({
    devices: { cancelPairing, pollPairing, startPairing },
  } as unknown as ReturnType<typeof Sdk.useTearleads>);
  const setIdentity = (next: object) =>
    useIdentity.mockReturnValue(
      next as ReturnType<typeof Identity.useIdentity>,
    );
  setIdentity(identity);
  restorers.push(
    interval.restore,
    () => useIdentity.mockRestore(),
    () => useTearleads.mockRestore(),
  );
  return {
    cancelPairing,
    poll: () => settle(interval.poll),
    setIdentity,
    startPairing,
  };
}

/** Renders the panel where the app runtime would: under a (web) host config. */
async function renderPanel(
  props: Partial<ComponentProps<typeof PairThisDevicePanel>> = {},
) {
  // A new element each time: React skips one that it has rendered before.
  const panel = () => (
    <PairThisDevicePanel
      onBack={() => undefined}
      onPaired={() => undefined}
      {...props}
    />
  );
  const view = render(panel(), { wrapper: AppHostConfigTestWrapper });
  await settle();
  const click = (name: string) =>
    settle(() => fireEvent.click(view.getByRole("button", { name })));
  return { click, rerender: () => view.rerender(panel()), view };
}

test("starts pairing, polls until approved, invokes completeDevicePairing once, and calls onPaired", async () => {
  const finished = Promise.withResolvers<ReturnType<typeof pairedWith>>();
  const completeDevicePairing = mock(() => finished.promise);
  const { cancelPairing, poll, setIdentity, startPairing } = mockPairing({
    completeDevicePairing,
  });
  // The panel closes at once, which must not cancel the finished pairing.
  const onPaired = mock(() => view.unmount());
  const { click, rerender, view } = await renderPanel({ onPaired });

  expect(view.getByText("ABCD-EFGH")).toBeTruthy();
  expect(startPairing).toHaveBeenCalledTimes(1);
  // Outside a native or desktop shell the new device reports a web browser.
  expect(startPairing.mock.calls[0]?.[0]?.descriptor?.platform).toBe("web");

  // Trigger poll approval: panel must ask the user to confirm the approving account
  // BEFORE calling completeDevicePairing.
  await poll();
  expect(completeDevicePairing).not.toHaveBeenCalled();
  expect(view.getByText("Confirm account to join")).toBeTruthy();
  expect(view.getByText("Account ID: user-1")).toBeTruthy();

  await click("Pair with this account");
  expect(completeDevicePairing).toHaveBeenCalledTimes(1);
  // Back button is hidden while completion is in flight.
  expect(view.queryByRole("button", { name: "Back" })).toBeNull();

  // Rerender with a new completeDevicePairing callback identity while completing:
  // startedRequestRef must prevent a duplicate finishPairing call.
  const completeAgain = mock(() => finished.promise);
  setIdentity({ completeDevicePairing: completeAgain });
  await settle(rerender);
  expect(completeAgain).not.toHaveBeenCalled();

  await settle(() => finished.resolve(pairedWith("user-1", "dev-2")));
  expect(onPaired).toHaveBeenCalledTimes(1);
  expect(cancelPairing).not.toHaveBeenCalled();
});

test("prompts for a two-factor code when finishPairing throws TwoFactorLoginError and retries with it", async () => {
  const completeDevicePairing = mock(
    async (_pairingId: string, _fp: string, _options?: unknown) =>
      pairedWith("user-1", "dev-2fa"),
  ).mockRejectedValueOnce(new TwoFactorLoginError("two_factor_required"));
  const { poll } = mockPairing({ completeDevicePairing });
  const onPaired = mock(() => undefined);
  const { click, view } = await renderPanel({ onPaired });

  await poll();
  await click("Pair with this account");
  expect(view.getByText("Verify two-factor code")).toBeTruthy();

  fireEvent.change(view.getByPlaceholderText("123456"), {
    target: { value: "654321" },
  });
  await click("Verify");
  expect(completeDevicePairing).toHaveBeenCalledTimes(2);
  expect(completeDevicePairing.mock.calls[1]?.[2]).toEqual({
    twoFactor: { code: "654321", method: "totp", rememberDevice: false },
  });
  expect(onPaired).toHaveBeenCalledTimes(1);
});

test("cancels active pairing on Back and unmount, and retries after a start failure", async () => {
  const { cancelPairing, startPairing } = mockPairing({});
  startPairing.mockResolvedValueOnce({
    reason: "Network offline",
    status: "unavailable",
  } as never);
  const onBack = mock(() => undefined);
  const { click, view } = await renderPanel({ onBack });
  expect(view.getByText("Could not pair this device")).toBeTruthy();

  await click("Generate new code");
  expect(view.getByText("ABCD-EFGH")).toBeTruthy();
  expect(startPairing).toHaveBeenCalledTimes(2);

  await click("Back");
  expect(cancelPairing).toHaveBeenCalledWith("pairing-1");
  expect(onBack).toHaveBeenCalledTimes(1);

  // Unmounting while a pairing session is active also cancels it.
  cancelPairing.mockClear();
  const second = await renderPanel({ onBack });
  second.view.unmount();
  expect(cancelPairing).toHaveBeenCalledWith("pairing-1");
});

test("forwards allowIdentitySwitch, shows readable pairing code, and disables confirming the already-signed-in account", async () => {
  const completeDevicePairing = mock(async () =>
    pairedWith("user-2", "dev-switched"),
  );
  const signedIn = {
    completeDevicePairing,
    localIdentitySwitchingAvailable: true,
    signingFingerprint: "9".repeat(64),
  };
  const { poll, setIdentity } = mockPairing(signedIn, "user-2");
  const onPaired = mock(() => undefined);
  const embedded = {
    allowIdentitySwitch: true,
    cancelLabel: "Close",
    currentSessionAuthenticated: true,
    embedded: true,
    onPaired,
    registerBackAction: false,
  };
  const { click, view } = await renderPanel(embedded);

  expect(view.getByLabelText("This device's pairing code")).toHaveProperty(
    "value",
    PAIRING.token,
  );
  expect(
    view.getByText(/Your current identity stays saved in Identity Manager/),
  ).toBeTruthy();

  await poll();
  expect(view.getByText("Verification code: ABCD-EFGH")).toBeTruthy();

  await click("Pair with this account");
  expect(completeDevicePairing).toHaveBeenCalledWith(
    "pairing-1",
    ACCOUNT_FINGERPRINT,
    { switchActiveIdentity: true },
  );
  expect(onPaired).toHaveBeenCalledWith({
    deviceId: "dev-switched",
    signingFingerprint: ACCOUNT_FINGERPRINT,
    userId: "user-2",
  });
  view.unmount();

  // When already signed into the approving account, confirming is disabled.
  setIdentity({ ...signedIn, signingFingerprint: ACCOUNT_FINGERPRINT });
  const sameAccount = await renderPanel(embedded);
  await poll();
  expect(
    sameAccount.view.getByText(
      "This device is already signed into this account.",
    ),
  ).toBeTruthy();
  expect(
    sameAccount.view.getByRole("button", { name: "Pair with this account" }),
  ).toHaveProperty("disabled", true);
});
