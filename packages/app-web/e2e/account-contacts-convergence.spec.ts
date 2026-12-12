import { expect, type Page, test } from "@playwright/test";
import {
  deriveUserSystemContainers,
  findUserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import { generateIdentityKeyPairsFromSeedPhrase } from "@tearleads/crypto";
import { createFirstIdentity } from "./createFirstIdentity";
import { revealRecoveryPassphrase } from "./recoveryQrCamera";
import { SIGNED_IN_API_URL, SIGNED_IN_APP_URL } from "./signedInServer";

/*
 * An account has one Contacts folder, whichever install made it. Two installs
 * of one account can derive different slots for it: the first launch derives
 * it from the root signing key, before the account has the key every later
 * install uses. A fresh install that created Contacts from what it could
 * derive, before it had listed the account, gave the account a second folder.
 * The self contact's document id is fixed per identity, so its create in the
 * second folder was refused for good, and the install showed "1 sync task
 * failed — Document create conflict belongs to another container or
 * organization" with its changes stuck.
 *
 * These run the two ways a fresh install joins an account that already has
 * Contacts: signing in again after destroying the device's data, and pairing.
 *
 * The last runs the first launch itself. It makes Contacts before the account
 * exists, on the earlier slot, and must upload it on the current one: two
 * installs that both find the account without Contacts then upload the same
 * slot, and the API refuses the second. The folder keeps what it held, and
 * the list the user is looking at never empties while it moves.
 */

test.use({
  baseURL: SIGNED_IN_APP_URL,
  viewport: { width: 1280, height: 900 },
});

const SYNCED = "All changes synced";

interface InstallActivity {
  /** Folders this install created on the API. */
  readonly folderUploads: string[];
  /** Sync failures this install logged. */
  readonly syncFailures: string[];
}

function watchInstall(page: Page): InstallActivity {
  const activity: InstallActivity = { folderUploads: [], syncFailures: [] };
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (
      url.origin === SIGNED_IN_API_URL &&
      url.pathname === "/containers/with-metadata-document" &&
      response.request().method() === "POST" &&
      response.ok()
    ) {
      activity.folderUploads.push(response.request().postData() ?? "");
    }
  });
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      message.text().includes("Failed to sync")
    ) {
      activity.syncFailures.push(message.text());
    }
  });
  return activity;
}

/** The sync tray reports nothing pending or failed, and keeps reporting it. */
async function expectSynced(page: Page): Promise<void> {
  const tray = page.locator(".sync-status-indicator").first();
  await expect(tray).toHaveAttribute("title", SYNCED, { timeout: 90_000 });
  // A refused create shows up a moment after the first quiet reading.
  await page.waitForTimeout(3_000);
  await expect(tray).toHaveAttribute("title", SYNCED, { timeout: 30_000 });
}

async function expectOneSelfContact(page: Page): Promise<void> {
  await page.goto("/app/contacts");
  const self = page.getByRole("button", { name: "Bob", exact: true });
  await expect(self.first()).toBeVisible({ timeout: 60_000 });
  await expect(self).toHaveCount(1);
}

/** Explorer's root lists the account's Contacts folder once. */
async function expectOneContactsFolder(page: Page): Promise<void> {
  const contacts = page.getByRole("button", { name: "Actions for Contacts" });
  await expect(contacts.first()).toBeVisible({ timeout: 60_000 });
  await expect(contacts).toHaveCount(1);
}

/** A new identity whose Contacts folder and self contact reached the API. */
async function createSyncedAccount(page: Page): Promise<InstallActivity> {
  const activity = watchInstall(page);
  await page.goto("/");
  await createFirstIdentity(page);
  await expect
    .poll(() => activity.folderUploads.length, { timeout: 90_000 })
    .toBe(1);
  await expectSynced(page);
  return activity;
}

async function logOutDestroyingLocalData(page: Page): Promise<void> {
  await page.goto("/app/identity-manager");
  const logOut = page.getByRole("button", { name: "Log Out" }).first();
  await expect(logOut).toBeVisible({ timeout: 30_000 });
  const dialog = page.getByRole("dialog");
  // The dialog can close under the first click while the database scope
  // settles, so open it until it stays.
  await expect(async () => {
    if (!(await dialog.isVisible())) await logOut.click({ timeout: 2_000 });
    await dialog.getByRole("checkbox").uncheck({ timeout: 2_000 });
    await dialog
      .getByRole("button", { name: "Log Out" })
      .click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(
    page.getByRole("button", { name: "Login", exact: true }),
  ).toBeVisible({ timeout: 30_000 });
}

async function logIn(page: Page): Promise<void> {
  // Without a reload the emptied database can stay closed after the log out,
  // and a login pressed while it is closed is refused on the device without a
  // request. That is a separate defect; this spec is about what the install
  // does once it is signed in, so it starts from a reloaded page.
  await page.goto("/app/identity-manager");
  await expect(
    page.locator(".sync-status-indicator").first(),
  ).not.toHaveAttribute("title", /^Checking sync status/u, {
    timeout: 90_000,
  });
  const login = page.getByRole("button", { name: "Login", exact: true });
  const loggedIn = page.getByRole("button", { name: "Log Out" }).first();
  await expect(async () => {
    if (await login.isVisible()) await login.click({ timeout: 2_000 });
    await expect(loggedIn).toBeVisible({ timeout: 30_000 });
  }).toPass({ timeout: 150_000 });
}

test("signing in again after destroying local data keeps the account's one Contacts folder", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const activity = await createSyncedAccount(page);

  await logOutDestroyingLocalData(page);
  await logIn(page);
  await page.goto("/");
  await expectSynced(page);

  expect(activity.folderUploads).toHaveLength(1);
  expect(activity.syncFailures).toEqual([]);
  await expectOneContactsFolder(page);
  await expectOneSelfContact(page);
});

/** Pairs the phone with the account the signed-in page holds. */
async function pairPhone(page: Page, phonePage: Page): Promise<void> {
  await phonePage.goto("/");
  await phonePage
    .getByRole("button", { name: "Pair this device", exact: true })
    .first()
    .click({ timeout: 60_000 });
  const code = phonePage.getByLabel("This device's pairing code").first();
  await expect(code).toHaveValue(/\S/u, { timeout: 60_000 });
  const token = await code.inputValue();

  await page.getByRole("button", { name: "Pair Device" }).first().click();
  const approval = page.getByRole("dialog");
  await approval.getByLabel("Pairing code").fill(token);
  await approval.getByRole("button", { name: "Continue" }).click();
  await approval
    .getByRole("button", { name: "Approve Device" })
    .click({ timeout: 60_000 });
  await phonePage
    .getByRole("button", { name: "Pair with this account" })
    .click({ timeout: 120_000 });
}

test("a paired device uses the account's Contacts folder", async ({
  browser,
  page,
}) => {
  test.setTimeout(420_000);
  await createSyncedAccount(page);

  const phone = await browser.newContext({
    baseURL: SIGNED_IN_APP_URL,
    viewport: { width: 390, height: 844 },
  });
  try {
    const paired = await phone.newPage();
    const activity = watchInstall(paired);
    await pairPhone(page, paired);
    await expectSynced(paired);

    expect(activity.folderUploads).toEqual([]);
    expect(activity.syncFailures).toEqual([]);
    // Read where pairing left the device: it is not reloaded here.
    await expectOneContactsFolder(paired);
  } finally {
    await phone.close();
  }
});

/**
 * The slot a first launch derives for Contacts before its account exists:
 * the one keyed by the root signing key, read from the recovery passphrase.
 */
async function earlierContactsSlot(page: Page): Promise<string> {
  await page.goto("/app/identity-manager/recovery-key");
  await expect(
    page.getByRole("button", { name: "View Recovery Key" }),
  ).toBeVisible({ timeout: 60_000 });
  const { signingKeyPair } = await generateIdentityKeyPairsFromSeedPhrase(
    await revealRecoveryPassphrase(page),
  );
  const contacts = findUserSystemContainer(
    await deriveUserSystemContainers({
      organizationId: null,
      rootContainerId: null,
      signingPrivateKey: signingKeyPair.signingPrivateKey,
    }),
    "contacts",
  );
  if (!contacts) throw new Error("No Contacts slot for the signing key.");
  return contacts.systemSlot;
}

interface ContactsListWatch {
  /** Times the list was read. */
  samples: number;
  /** Reads that found no contact at all. */
  empty: number;
  /** Reads that did not find the contact added before the account existed. */
  withoutOfflineContact: number;
  /** Reads that found more than one row for one contact. */
  duplicated: number;
}

/** Reads the Contacts list on every change to the page, from now on. */
async function watchContactsList(
  page: Page,
  offlineContact: string,
): Promise<void> {
  await page.evaluate((name) => {
    const watch: ContactsListWatch = {
      duplicated: 0,
      empty: 0,
      samples: 0,
      withoutOfflineContact: 0,
    };
    const read = () => {
      const names = [...document.querySelectorAll(".contacts-sidebar-row")].map(
        (row) => row.textContent?.trim() ?? "",
      );
      watch.samples += 1;
      if (names.length === 0) watch.empty += 1;
      if (!names.some((row) => row.includes(name))) {
        watch.withoutOfflineContact += 1;
      }
      if (new Set(names).size !== names.length) watch.duplicated += 1;
    };
    new MutationObserver(read).observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    read();
    Object.assign(window, { contactsListWatch: watch });
  }, offlineContact);
}

function readContactsListWatch(page: Page): Promise<ContactsListWatch> {
  return page.evaluate(
    () =>
      (window as unknown as { contactsListWatch: ContactsListWatch })
        .contactsListWatch,
  );
}

test("a first launch uploads its Contacts on the current slot, with the contacts it held, and the list never empties", async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(420_000);
  const activity = watchInstall(page);
  // Until registration is let through, the install has an identity and no
  // account: what a first launch is while it is offline.
  const registration = Promise.withResolvers<void>();
  await context.route(`${SIGNED_IN_API_URL}/auth/register`, async (route) => {
    await registration.promise;
    await route.continue().catch(() => undefined);
  });

  try {
    await page.goto("/");
    await createFirstIdentity(page);
    await page.goto("/app/contacts/new");
    await page.getByLabel("Nickname", { exact: true }).fill("Ada");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/contacts\/contact\/[^/]+$/u);

    await page.goto("/app/contacts");
    const rows = page.locator(".contacts-sidebar-row");
    await expect(rows.filter({ hasText: "Ada" })).toHaveCount(1, {
      timeout: 60_000,
    });
    await expect(rows).toHaveCount(2);
    expect(activity.folderUploads).toEqual([]);
    await watchContactsList(page, "Ada");

    // The account comes into being with the list on screen.
    registration.resolve();
    await expect
      .poll(() => activity.folderUploads.length, { timeout: 120_000 })
      .toBe(1);
    await expectSynced(page);
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Bob" })).toHaveCount(1);

    const watch = await readContactsListWatch(page);
    expect(watch.samples).toBeGreaterThan(1);
    expect({
      duplicated: watch.duplicated,
      empty: watch.empty,
      withoutOfflineContact: watch.withoutOfflineContact,
    }).toEqual({ duplicated: 0, empty: 0, withoutOfflineContact: 0 });
  } finally {
    registration.resolve();
  }

  // One folder, on the slot every install derives: not the one this install
  // made its copy on.
  expect(activity.folderUploads).toHaveLength(1);
  expect(activity.syncFailures).toEqual([]);
  const uploaded: { systemSlot?: string } = JSON.parse(
    activity.folderUploads[0] ?? "{}",
  );
  expect(uploaded.systemSlot).toMatch(/^sys_v1_/u);
  expect(uploaded.systemSlot).not.toBe(await earlierContactsSlot(page));

  // What the folder held reached the account: a paired device, which derives
  // the current slot alone, finds both contacts in it and uploads no folder.
  await page.goto("/");
  await expectSynced(page);
  const phone = await browser.newContext({
    baseURL: SIGNED_IN_APP_URL,
    viewport: { width: 390, height: 844 },
  });
  try {
    const paired = await phone.newPage();
    const pairedActivity = watchInstall(paired);
    await pairPhone(page, paired);
    await expectSynced(paired);
    // Opened from the menu: the paired device is not reloaded here.
    await paired.getByRole("button", { name: "Menu", exact: true }).click();
    await paired
      .getByRole("navigation", { name: "Apps" })
      .getByRole("link", { name: "Contacts", exact: true })
      .click();
    const pairedRows = paired.locator(".contacts-sidebar-row");
    await expect(pairedRows.filter({ hasText: "Ada" })).toHaveCount(1, {
      timeout: 60_000,
    });
    await expect(pairedRows.filter({ hasText: "Bob" })).toHaveCount(1);
    await expect(pairedRows).toHaveCount(2);
    expect(pairedActivity.folderUploads).toEqual([]);
    expect(pairedActivity.syncFailures).toEqual([]);
  } finally {
    await phone.close();
  }
});
