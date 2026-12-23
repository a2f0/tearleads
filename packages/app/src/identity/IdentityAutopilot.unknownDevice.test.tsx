import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  interact,
  openIdentityManagerForPane,
} from "../../test/helpers/dual-pane/dualPaneCore";
import { restorePaneRecoveryKey } from "../../test/helpers/dual-pane/dualPaneRecoveryKit";
import { requestPath } from "../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  setLifecycleNetworkMode,
  unmountLifecyclePane,
  waitForLifecycleQuiet,
} from "../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/paneTestUtils";
import {
  createAccount,
  deviceCards,
  expectNotes,
  type Install,
  installConfig,
  logOut,
  openDevices,
  pairInstall,
  removeOtherDevice,
  sentSince,
  signedIn,
  storedDevice,
  TIMEOUT,
  writeNote,
} from "../../test/helpers/removedInstallKit";
import { sqliteDbNameForSigningFingerprint } from "../providers/db/sqliteDbName";
import { DEVICE_UNKNOWN_MESSAGE } from "./autoAuthentication";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const EARLIER_NOTE = "Sent before the data was deleted";
const SIGNED_OUT_NOTE = "Written before the click";

/** Closes the install and deletes its database, which nothing in the app does. */
async function loseDatabase(
  install: Install,
  config: ReturnType<typeof installConfig>,
): Promise<void> {
  const fingerprint = install.sdk().identity.signingFingerprint;
  if (!fingerprint) throw new Error("Expected an identity.");
  await unmountLifecyclePane(install);
  await config.deleteEngineDatabase?.({
    dbName: sqliteDbNameForSigningFingerprint(fingerprint),
    persistence: "opfs-sahpool",
    scopeKey: "",
  });
}

/**
 * The folder that the note was written in is not the account's own, which this
 * install did not know. The page asks before it sends the note there.
 */
async function sendToAccountFolder(install: Install, title: string) {
  await expectNotes(install, [title]);
  const explorer = install.pane.querySelector<HTMLElement>(".explorer");
  if (!explorer) throw new Error("Expected Explorer.");
  const table = within(explorer).getByRole("table");
  await interact(() => {
    fireEvent.click(within(table).getByRole("button", { name: title }));
  });
  const send = { name: "Send to new location" };
  const banner = await within(install.pane).findByRole("button", send, TIMEOUT);
  await interact(() => {
    fireEvent.click(banner);
  });
  const dialog = await within(install.pane).findByRole("dialog");
  await interact(() => {
    fireEvent.click(within(dialog).getByRole("button", send));
  });
  await waitForLifecycleQuiet();
}

/** Without a connection, the page says so and the button does what it did. */
async function failToAdd(window: HTMLElement): Promise<void> {
  const add = { name: "Add This Device" };
  const button = await within(window).findByRole("button", add, TIMEOUT);
  await interact(() => {
    fireEvent.click(button);
  });
  await within(window).findByText(
    "Authentication failed: no network connection.",
    {},
    TIMEOUT,
  );
  within(window).getByRole("button", add);
}

/** Restores the account while the install is being set up. */
async function enterPhrase(install: Install, seedPhrase: string) {
  const onboarding = within(install.pane);
  fireEvent.click(
    await onboarding.findByRole("button", { name: "Restore identity" }),
  );
  fireEvent.change(
    onboarding.getByRole("textbox", { name: "Recovery passphrase" }),
    { target: { value: seedPhrase } },
  );
  fireEvent.click(
    onboarding.getByRole("button", { name: "Restore from passphrase" }),
  );
}

async function addThisDevice(install: Install): Promise<void> {
  const window = await openIdentityManagerForPane(install.pane);
  await within(window).findByText(DEVICE_UNKNOWN_MESSAGE, {}, TIMEOUT);
  expect(within(window).queryByRole("button", { name: "Login" })).toBeNull();
  await clickAddThisDevice(install, window);
}

async function clickAddThisDevice(install: Install, window: HTMLElement) {
  const add = { name: "Add This Device" };
  const button = await within(window).findByRole("button", add, TIMEOUT);
  await interact(() => {
    fireEvent.click(button);
  });
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
  await waitForLifecycleQuiet();
}

/**
 * Logs out without keeping the local data. The page offers what a press then
 * does from the start, and not only once the emptied database is read.
 */
async function logOutDeletingData(install: Install): Promise<void> {
  let sawLogin = false;
  const observer = new MutationObserver(() => {
    sawLogin ||=
      within(install.pane).queryByRole("button", { name: "Login" }) !== null;
  });
  observer.observe(install.pane, { childList: true, subtree: true });
  await logOut(install, false);
  observer.disconnect();
  within(install.pane).getByRole("button", { name: "Add This Device" });
  expect(sawLogin).toBe(false);
}

for (const lost of ["at the log out", "with its database"] as const) {
  test(
    `a removed install that lost its device keys ${lost} is added again by one click and not by itself`,
    async () => {
      useTestApiAppHandlers();
      const config = installConfig("created", true);
      let install = renderLifecyclePane(config);
      await createAccount(install);
      const other = renderLifecyclePane(installConfig("paired", false));
      await pairInstall(other, install);
      const device = await storedDevice(install);
      await writeNote(install, EARLIER_NOTE);
      await waitForLifecycleQuiet();
      if (lost === "at the log out") await logOutDeletingData(install);
      else await loseDatabase(install, config);
      await removeOtherDevice(other);

      const startedAt = listProxiedApiRequests().length;
      if (lost === "with its database") {
        install = renderLifecyclePane(config);
        await waitForLifecycleQuiet();
      }
      expect(signedIn(install)).toBe(false);
      await writeNote(install, SIGNED_OUT_NOTE);
      await waitForLifecycleQuiet();
      // It does not even sign in, with whichever key.
      expect(sentSince(startedAt, "POST", "/auth/challenge")).toEqual([]);
      expect(sentSince(startedAt, "PUT", "/auth/device-state")).toEqual([]);

      await addThisDevice(install);
      expect(sentSince(startedAt, "PUT", "/auth/device-state")).toHaveLength(1);
      const added = await storedDevice(install);
      expect(added?.status).toBe("enrolled");
      expect(added?.deviceId).not.toBe(device?.deviceId);
      const devices = await openDevices(install);
      await waitFor(
        () => expect(deviceCards(devices)).toHaveLength(2),
        TIMEOUT,
      );
      await sendToAccountFolder(install, SIGNED_OUT_NOTE);
      await expectNotes(other, [EARLIER_NOTE, SIGNED_OUT_NOTE]);
    },
    PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
  );
}

test(
  "the recovery phrase entered on an install without device keys needs no further click",
  async () => {
    useTestApiAppHandlers();
    const install = renderLifecyclePane(installConfig("created", true));
    const seedPhrase = await createAccount(install);
    await logOut(install, false);
    const enteredAt = listProxiedApiRequests().length;
    await restorePaneRecoveryKey(install.pane, seedPhrase);
    await waitForLifecycleQuiet();
    expect(signedIn(install)).toBe(true);
    expect(sentSince(enteredAt, "PUT", "/auth/device-state")).toHaveLength(1);
    // It holds the root key as before, and not only a device's own.
    expect(install.sdk().identity.snapshot.signingKeyPair).not.toBeNull();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "an install without device keys says why it could not be added",
  async () => {
    let connected = true;
    useTestApiAppHandlers({
      rewriteResponse: async (request, response) =>
        connected || requestPath(request.url) !== "/auth/challenge"
          ? response
          : Response.error(),
    });
    const install = renderLifecyclePane(installConfig("created", true));
    await createAccount(install);
    await logOut(install, false);
    connected = false;
    await setLifecycleNetworkMode(install.pane, true);
    await failToAdd(await openIdentityManagerForPane(install.pane));
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "an install that is added only after its sign-in is an ordinary one at the next log out",
  async () => {
    let answersDeviceList = true;
    useTestApiAppHandlers({
      rewriteResponse: async (request, response) =>
        answersDeviceList ||
        !requestPath(request.url).startsWith("/auth/device-state")
          ? response
          : new Response(null, { status: 503 }),
    });
    const install = renderLifecyclePane(installConfig("created", true));
    await createAccount(install);
    await logOut(install, false);
    answersDeviceList = false;
    await addThisDevice(install);
    expect(await storedDevice(install)).toBeNull();
    answersDeviceList = true;
    await waitFor(
      async () =>
        expect((await storedDevice(install))?.status).toBe("enrolled"),
      TIMEOUT,
    );
    await waitForLifecycleQuiet();

    await logOut(install);
    const window = await openIdentityManagerForPane(install.pane);
    await within(window).findByRole("button", { name: "Login" }, TIMEOUT);
    expect(within(window).queryByText(DEVICE_UNKNOWN_MESSAGE)).toBeNull();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "an install whose database alone knows the account stays with its reason and its button after a failure",
  async () => {
    let enrolls = true;
    let connected = true;
    useTestApiAppHandlers({
      rewriteResponse: async (request, response) => {
        const path = requestPath(request.url);
        if (!connected && path === "/auth/challenge") return Response.error();
        return !enrolls &&
          request.method === "PUT" &&
          path === "/auth/device-state"
          ? new Response(null, { status: 403 })
          : response;
      },
    });
    const created = renderLifecyclePane(installConfig("created", false));
    const seedPhrase = await createAccount(created);

    // Its enrollment is refused, so it is signed in and holds no device keys.
    const config = installConfig("restored", true);
    let install = renderLifecyclePane(config);
    enrolls = false;
    await enterPhrase(install, seedPhrase);
    await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
    await waitForLifecycleQuiet();
    expect(await storedDevice(install)).toBeNull();
    await unmountLifecyclePane(install);
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("tearleads.local-session:"))
        localStorage.removeItem(key);
    }

    connected = false;
    install = renderLifecyclePane(config);
    await waitForLifecycleQuiet();
    expect(install.sdk().session.snapshot.userId).toBeNull();
    await setLifecycleNetworkMode(install.pane, true);
    const window = await openIdentityManagerForPane(install.pane);
    await within(window).findByText(DEVICE_UNKNOWN_MESSAGE, {}, TIMEOUT);
    await failToAdd(window);

    enrolls = true;
    connected = true;
    await setLifecycleNetworkMode(install.pane, false);
    await clickAddThisDevice(install, window);
    expect((await storedDevice(install))?.status).toBe("enrolled");
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
