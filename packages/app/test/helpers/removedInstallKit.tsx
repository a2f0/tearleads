import { expect } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  answerAccountNamePrompt,
  chooseNewIdentity,
  confirmRecoveryKeyBackup,
} from "./accountNamePrompt";
import {
  interact,
  openIdentityManagerForPane,
  selectContainerAndWaitForItemTable,
} from "./dual-pane/dualPaneCore";
import {
  openExplorer,
  writeNoteInContainer,
} from "./dual-pane/dualPaneExplorerKit";
import { requestPath } from "./dualPaneRequestSummary";
import { listProxiedApiRequests } from "./msw/server";
import {
  renderLifecyclePane,
  waitForLifecycleQuiet,
} from "./paneLifecycleTestUtils";
import {
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "./paneTestUtils";

export const API_ORIGIN = "http://localhost:3001";
export const TIMEOUT = { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS };

export type Install = ReturnType<typeof renderLifecyclePane>;

/**
 * An install with its own storage. One that `remembers` its identity has it
 * again after a reload. One that does not could register it for a moment while
 * its recovery opens the database again.
 */
export function installConfig(name: string, remembers: boolean) {
  return createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace: remembers
      ? `${name}-${crypto.randomUUID()}`
      : undefined,
    reopenableEngineVaults: true,
    promptAccountName: true,
  });
}

export function signedIn(install: Install): boolean {
  return install.sdk().session.snapshot.isAuthenticated;
}

export async function openDevices(install: Install): Promise<HTMLElement> {
  const window = await openIdentityManagerForPane(install.pane);
  await interact(() => {
    fireEvent.click(within(window).getByRole("button", { name: "Devices" }));
  });
  return window;
}

export function deviceCards(window: HTMLElement): HTMLElement[] {
  return [
    ...window.querySelectorAll<HTMLElement>(".identity-manager-device-card"),
  ];
}

/** Opens the Devices list, which names these platforms, in any order. */
export async function expectPlatforms(
  install: Install,
  platforms: readonly string[],
): Promise<void> {
  const window = await openDevices(install);
  await waitFor(() => {
    // A device that does not say what it is shows its ID there.
    const listed = deviceCards(window).map(
      (card) =>
        card
          .querySelector(".identity-manager-device-meta")
          ?.textContent?.split(" · ")[0],
    );
    expect(listed.sort()).toEqual([...platforms].sort());
  }, TIMEOUT);
}

/** Removes the account's one other device. */
export async function removeOtherDevice(install: Install): Promise<void> {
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
export async function storedDevice(install: Install) {
  const { userId } = install.sdk().session.snapshot;
  if (!userId) throw new Error("Expected an account.");
  const answer = await install.engineClient()?.dispatch({
    identityTrustDomain: API_ORIGIN,
    method: "getDeviceEnrollment",
    userId,
  });
  return answer?.kind === "deviceEnrollment" ? answer.enrollment : null;
}

async function showExplorer(install: Install): Promise<void> {
  if (!install.pane.querySelector(".explorer")) {
    await openExplorer(install.pane);
  }
}

export async function writeNote(
  install: Install,
  title: string,
): Promise<void> {
  await showExplorer(install);
  await writeNoteInContainer(install.pane, "/", title);
}

export async function expectNotes(
  install: Install,
  titles: readonly string[],
): Promise<void> {
  await showExplorer(install);
  const table = await selectContainerAndWaitForItemTable(install.pane, "/");
  for (const title of titles) {
    await within(table).findByRole("button", { name: title }, TIMEOUT);
  }
}

/**
 * The folder that the note was written in is not the account's own, which this
 * install did not know. The page asks before it sends the note there.
 */
export async function sendToAccountFolder(install: Install, title: string) {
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

/** Goes through the first launch, and returns the account's recovery phrase. */
export async function createAccount(install: Install): Promise<string> {
  await chooseNewIdentity(install.pane);
  await answerAccountNamePrompt(install.pane);
  await confirmRecoveryKeyBackup(install.pane);
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
  await waitForLifecycleQuiet();
  const { seedPhrase } = install.sdk().identity.snapshot;
  if (!seedPhrase) throw new Error("Expected a recovery phrase.");
  return seedPhrase;
}

/** Restores the account while the install is being set up. */
export async function enterPhrase(
  install: Install,
  seedPhrase: string,
): Promise<void> {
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

export async function clickOnScreen(name: string): Promise<void> {
  const button = await screen.findByRole("button", { name }, TIMEOUT);
  await interact(() => {
    fireEvent.click(button);
  });
}

/** Signs out by hand, and keeps the local data with the device in it, or not. */
export async function logOut(
  install: Install,
  keepsLocalData = true,
): Promise<void> {
  const window = await openIdentityManagerForPane(install.pane);
  const toolbar = within(window).getByRole("toolbar", { name: "Toolbar" });
  await interact(() => {
    fireEvent.click(within(toolbar).getByRole("button", { name: "Log Out" }));
  });
  const dialog = await within(install.pane).findByRole("dialog");
  if (!keepsLocalData) {
    await interact(() => {
      fireEvent.click(within(dialog).getByRole("checkbox"));
    });
  }
  await interact(() => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Log Out" }));
  });
  await waitFor(() => expect(signedIn(install)).toBe(false), TIMEOUT);
  await waitForLifecycleQuiet();
}

/** Opens the dialog behind the button in the tray. */
export async function openPairing(install: Install): Promise<void> {
  await interact(() => {
    fireEvent.click(
      within(install.pane).getByRole("button", { name: "Pair Device" }),
    );
  });
}

/**
 * Has `approver` add the install that shows its pairing code, which then finishes.
 * `beforeApproval` runs while the page asks for the approval.
 */
export async function approvePairing(
  install: Install,
  approver: Install,
  beforeApproval?: () => Promise<void>,
): Promise<void> {
  const code = await screen.findByLabelText<HTMLInputElement>(
    "This device's pairing code",
    {},
    TIMEOUT,
  );
  await openPairing(approver);
  fireEvent.change(await screen.findByLabelText("Pairing code"), {
    target: { value: code.value },
  });
  await clickOnScreen("Continue");
  await beforeApproval?.();
  await clickOnScreen("Approve Device");
  await clickOnScreen("Pair with this account");
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
}

/** Brings a new install into the account of `approver`, without its phrase. */
export async function pairInstall(
  install: Install,
  approver: Install,
  beforeApproval?: () => Promise<void>,
): Promise<void> {
  fireEvent.click(
    await within(install.pane).findByRole("button", {
      name: "Pair this device",
    }),
  );
  await approvePairing(install, approver, beforeApproval);
  await clickOnScreen("Done");
  await waitForLifecycleQuiet();
}

/** An account on two installs: one created it, the other was paired with it. */
export async function openPairedInstalls(created: string, paired: string) {
  const first = renderLifecyclePane(installConfig(created, false));
  await createAccount(first);
  const second = renderLifecyclePane(installConfig(paired, false));
  await pairInstall(second, first);
  return [first, second] as const;
}

export function sentSince(from: number, method: string, path: string) {
  return listProxiedApiRequests()
    .slice(from)
    .filter(
      (request) =>
        request.method === method && requestPath(request.url) === path,
    );
}
