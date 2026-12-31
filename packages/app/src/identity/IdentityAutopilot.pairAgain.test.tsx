import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { interact } from "../../test/helpers/dual-pane/dualPaneCore";
import {
  approvePairing,
  clickOnScreen,
  deviceCards,
  expectNotes,
  installConfig,
  logOut,
  openDevices,
  openPairedInstalls,
  openPairing,
  removeOtherDevice,
  sentSince,
  signedIn,
  storedDevice,
  TIMEOUT,
  waitForCreatedAccount,
  writeNote,
} from "../../test/helpers/identity/removedInstallKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  setLifecycleNetworkMode,
  waitForLifecycleQuiet,
  waitForLifecycleSettled,
} from "../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const UNSENT_NOTE = "Not sent yet at the removal";

/** Both dialogs are on one screen here, and each has a button of the same name. */
async function closeSuccess(message: RegExp): Promise<void> {
  const text = await screen.findByText(message, {}, TIMEOUT);
  const view = text.closest<HTMLElement>(".device-pairing-success");
  if (!view) throw new Error("Expected the end of a pairing.");
  await interact(() => {
    fireEvent.click(within(view).getByRole("button", { name: "Done" }));
  });
}

for (const removed of ["created", "paired"] as const) {
  test(
    `a removed install that ${removed === "created" ? "created" : "was paired with"} the account is paired again`,
    async () => {
      useTestApiAppHandlers();
      const [created, paired] = await openPairedInstalls("created", "paired");
      const [install, other] =
        removed === "created" ? [created, paired] : [paired, created];
      const before = await storedDevice(install);
      await setLifecycleNetworkMode(install.pane, true);
      await writeNote(install, UNSENT_NOTE);
      await removeOtherDevice(other);
      await waitForLifecycleSettled();
      await setLifecycleNetworkMode(install.pane, false);
      await waitFor(() => expect(signedIn(install)).toBe(false), TIMEOUT);
      await waitForLifecycleQuiet();
      // Nothing that is signed told it, so its record still has the old device.
      expect(await storedDevice(install)).toEqual(before);

      const pairingAt = listProxiedApiRequests().length;
      await openPairing(install);
      await approvePairing(install, other);
      await closeSuccess(/has been added to your account/);
      await closeSuccess(/is now paired and signed in/);
      await waitForLifecycleQuiet();
      const after = await storedDevice(install);
      expect(after?.status).toBe("enrolled");
      expect(after?.deviceId).not.toBe(before?.deviceId);
      expect(sentSince(pairingAt, "PUT", "/auth/device-state")).toHaveLength(1);
      expect(sentSince(0, "POST", "/auth/register")).toHaveLength(1);
      const devices = await openDevices(install);
      await waitFor(
        () => expect(deviceCards(devices)).toHaveLength(2),
        TIMEOUT,
      );
      await expectNotes(other, [UNSENT_NOTE]);
    },
    PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
  );
}

test(
  "an install that is still registered signs in instead, or pairs with another account",
  async () => {
    useTestApiAppHandlers();
    const install = renderLifecyclePane(
      installConfig("only", false, { promptAccountName: false }),
    );
    await waitForCreatedAccount(install);
    const before = await storedDevice(install);
    await logOut(install);

    await openPairing(install);
    await screen.findByText("No pairing needed", {}, TIMEOUT);
    expect(sentSince(0, "POST", "/auth/device-pairing")).toHaveLength(0);
    await clickOnScreen("Pair with another account");
    await screen.findByLabelText("This device's pairing code", {}, TIMEOUT);
    expect(sentSince(0, "POST", "/auth/device-pairing")).toHaveLength(1);
    await clickOnScreen("New code");
    await waitFor(
      () =>
        expect(sentSince(0, "POST", "/auth/device-pairing")).toHaveLength(2),
      TIMEOUT,
    );
    await clickOnScreen("Close");

    await openPairing(install);
    await clickOnScreen("Sign in");
    await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
    await waitForLifecycleQuiet();
    expect(screen.queryByText("No pairing needed")).toBeNull();
    expect(await storedDevice(install)).toEqual(before);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
