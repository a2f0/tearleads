import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  answerAccountNamePrompt,
  chooseNewIdentity,
  confirmRecoveryKeyBackup,
} from "../../test/helpers/accountNamePrompt";
import {
  interact,
  openIdentityManagerForPane,
  selectContainerAndWaitForItemTable,
} from "../../test/helpers/dual-pane/dualPaneCore";
import {
  openExplorer,
  writeNoteInContainer,
} from "../../test/helpers/dual-pane/dualPaneExplorerKit";
import { restorePaneRecoveryKey } from "../../test/helpers/dual-pane/dualPaneRecoveryKit";
import { requestPath } from "../../test/helpers/dualPaneRequestSummary";
import { execSqlInTestEngineNamespace } from "../../test/helpers/inMemoryEngineClientFactory";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  expectNoLateLifecycleRequests,
  renderLifecyclePane,
  setLifecycleNetworkMode,
  unmountLifecyclePane,
  waitForLifecycleQuiet,
} from "../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/paneTestUtils";
import { DEVICE_REMOVED_MESSAGE } from "./autoAuthentication";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const API_ORIGIN = "http://localhost:3001";
const SENT_NOTE = "Sent before the removal";
const UNSENT_NOTE = "Not sent yet at the removal";
const SIGNED_OUT_NOTE = "Written while signed out";
const LATER_NOTE = "Written elsewhere after the recovery";
const TIMEOUT = { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS };

type Install = ReturnType<typeof renderLifecyclePane>;

/**
 * An install with its own storage. One that `remembers` its identity has it
 * again after a reload. One that does not could register it for a moment while
 * its recovery opens the database again.
 */
function installConfig(name: string, remembers: boolean) {
  return createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace: remembers
      ? `${name}-${crypto.randomUUID()}`
      : undefined,
    reopenableEngineVaults: true,
    promptAccountName: true,
  });
}

function signedIn(install: Install): boolean {
  return install.sdk().session.snapshot.isAuthenticated;
}

async function openDevices(install: Install): Promise<HTMLElement> {
  const window = await openIdentityManagerForPane(install.pane);
  await interact(() => {
    fireEvent.click(within(window).getByRole("button", { name: "Devices" }));
  });
  return window;
}

function deviceCards(window: HTMLElement): HTMLElement[] {
  return [
    ...window.querySelectorAll<HTMLElement>(".identity-manager-device-card"),
  ];
}

/** Removes the account's one other device. */
async function removeOtherDevice(install: Install): Promise<void> {
  const window = await openDevices(install);
  await waitFor(() => expect(deviceCards(window)).toHaveLength(2), TIMEOUT);
  const [other] = deviceCards(window).filter(
    (card) => within(card).queryByText("This device") === null,
  );
  if (!other) throw new Error("Expected the other device.");
  await interact(() => {
    fireEvent.click(within(other).getByRole("button", { name: "Remove" }));
  });
  const dialog = await within(install.pane).findByRole("dialog");
  await interact(() => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove Device" }),
    );
  });
  await waitFor(() => expect(deviceCards(window)).toHaveLength(1), TIMEOUT);
}

/**
 * What the install holds about its own device. The number of key epochs and the
 * contacts slot come from the account's secret keys, if they are still there.
 */
async function storedDevice(install: Install) {
  const { userId } = install.sdk().session.snapshot;
  if (!userId) throw new Error("Expected an account.");
  const answer = await install.engineClient()?.dispatch({
    identityTrustDomain: API_ORIGIN,
    method: "getDeviceEnrollment",
    userId,
  });
  return answer?.kind === "deviceEnrollment" ? answer.enrollment : null;
}

/** The private keys of the device, read from the database of a closed install. */
function expectStoredPrivateKeys(namespace: string | undefined): void {
  if (!namespace) throw new Error("Expected an install with a namespace.");
  const rows = execSqlInTestEngineNamespace(
    namespace,
    `SELECT "status", length("signing_private_key") > 0 AS "signs",
            length("encapsulation_secret_key") > 0 AS "decrypts"
     FROM "user_device_enrollments"`,
  );
  expect(rows).toEqual([{ decrypts: 1, signs: 1, status: "enrolled" }]);
}

async function showExplorer(install: Install): Promise<void> {
  if (!install.pane.querySelector(".explorer")) {
    await openExplorer(install.pane);
  }
}

async function writeNote(install: Install, title: string): Promise<void> {
  await showExplorer(install);
  await writeNoteInContainer(install.pane, "/", title);
}

async function expectNotes(
  install: Install,
  titles: readonly string[],
): Promise<void> {
  await showExplorer(install);
  const table = await selectContainerAndWaitForItemTable(install.pane, "/");
  for (const title of titles) {
    await within(table).findByRole("button", { name: title }, TIMEOUT);
  }
}

/** Goes through the first launch, and returns the account's recovery phrase. */
async function createAccount(install: Install): Promise<string> {
  await chooseNewIdentity(install.pane);
  await answerAccountNamePrompt(install.pane);
  await confirmRecoveryKeyBackup(install.pane);
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
  await waitForLifecycleQuiet();
  const { seedPhrase } = install.sdk().identity.snapshot;
  if (!seedPhrase) throw new Error("Expected a recovery phrase.");
  return seedPhrase;
}

/** Brings a new install into the account of `approver`, without its phrase. */
async function pairInstall(install: Install, approver: Install): Promise<void> {
  fireEvent.click(
    await within(install.pane).findByRole("button", {
      name: "Pair this device",
    }),
  );
  const code = await within(install.pane).findByLabelText<HTMLInputElement>(
    "This device's pairing code",
    {},
    TIMEOUT,
  );
  const clickOnScreen = async (name: string) => {
    const button = await screen.findByRole("button", { name }, TIMEOUT);
    await interact(() => {
      fireEvent.click(button);
    });
  };
  await interact(() => {
    fireEvent.click(
      within(approver.pane).getByRole("button", { name: "Pair Device" }),
    );
  });
  fireEvent.change(await screen.findByLabelText("Pairing code"), {
    target: { value: code.value },
  });
  await clickOnScreen("Continue");
  await clickOnScreen("Approve Device");
  await clickOnScreen("Pair with this account");
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
  await clickOnScreen("Done");
  await waitForLifecycleQuiet();
}

function sentSince(from: number, method: string, path: string) {
  return listProxiedApiRequests()
    .slice(from)
    .filter(
      (request) =>
        request.method === method && requestPath(request.url) === path,
    );
}

for (const [removed, reload] of [
  ["created", false],
  ["paired", true],
] as const) {
  test(
    `a removed install that ${removed === "created" ? "created" : "was paired with"} the account comes back as one new device with its recovery key${reload ? " after a reload" : ""}`,
    async () => {
      useTestApiAppHandlers();
      const configs = {
        created: installConfig("created", reload),
        paired: installConfig("paired", reload),
      };
      const created = renderLifecyclePane(configs.created);
      const seedPhrase = await createAccount(created);
      const paired = renderLifecyclePane(configs.paired);
      await pairInstall(paired, created);
      const other = removed === "created" ? paired : created;
      let install = removed === "created" ? created : paired;
      const { userId } = other.sdk().session.snapshot;
      const device = await storedDevice(install);
      expect(device?.status).toBe("enrolled");
      const { seedPhrase: storedPhrase } = install.sdk().identity.snapshot;

      await writeNote(install, SENT_NOTE);
      await waitForLifecycleQuiet();
      await setLifecycleNetworkMode(install.pane, true);
      await writeNote(install, UNSENT_NOTE);
      await removeOtherDevice(other);
      await waitForLifecycleQuiet();
      expect(signedIn(install)).toBe(true);
      await setLifecycleNetworkMode(install.pane, false);
      await waitFor(() => expect(signedIn(install)).toBe(false), TIMEOUT);
      await waitForLifecycleQuiet();
      const identityManager = await openIdentityManagerForPane(install.pane);
      const reasonsShown = within(identityManager).queryAllByText(
        DEVICE_REMOVED_MESSAGE,
      ).length;
      if (reload) {
        await unmountLifecyclePane(install);
        expectStoredPrivateKeys(configs[removed].localIdentityNamespace);
        install = renderLifecyclePane(configs[removed]);
        await waitForLifecycleQuiet();
      }

      // The server's word alone costs the install its sign-in and nothing else.
      expect(await storedDevice(install)).toEqual(device);
      expect(install.sdk().identity.snapshot.seedPhrase).toBe(storedPhrase);
      await writeNote(install, SIGNED_OUT_NOTE);
      const ownNotes = [SENT_NOTE, UNSENT_NOTE, SIGNED_OUT_NOTE];
      await expectNotes(install, ownNotes);

      const phraseAt = listProxiedApiRequests().length;
      await restorePaneRecoveryKey(install.pane, seedPhrase);
      await waitForLifecycleQuiet();
      await expectNoLateLifecycleRequests();

      expect(signedIn(install)).toBe(true);
      expect(install.sdk().session.snapshot.userId).toBe(userId);
      // Only the account's first install ever registered.
      expect(sentSince(0, "POST", "/auth/register")).toHaveLength(1);
      expect(sentSince(phraseAt, "PUT", "/auth/device-state")).toHaveLength(1);
      expect((await storedDevice(install))?.status).toBe("enrolled");
      expect((await storedDevice(install))?.deviceId).not.toBe(
        device?.deviceId,
      );
      // The other device and this one: neither the removed one nor a third.
      const devices = await openDevices(install);
      await waitFor(
        () => expect(deviceCards(devices)).toHaveLength(2),
        TIMEOUT,
      );
      // What it had not sent arrives, and so does what others write from now on.
      await expectNotes(other, ownNotes);
      await writeNote(other, LATER_NOTE);
      await expectNotes(install, [...ownNotes, LATER_NOTE]);
      // Before the recovery, the page had said why without a click on Login.
      expect(reasonsShown).toBe(1);
    },
    PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
  );
}
