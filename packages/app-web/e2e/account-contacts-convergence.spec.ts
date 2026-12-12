import { expect, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "./createFirstIdentity";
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

/** Identity Manager, signed in. */
async function openIdentityManager(page: Page): Promise<void> {
  await page.goto("/app/identity-manager");
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 30_000 });
}

/** From Identity Manager, with no navigation of its own. */
async function logOutDestroyingLocalData(page: Page): Promise<void> {
  const logOut = page.getByRole("button", { name: "Log Out" }).first();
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

/** One press of Login, with no reload since the log out, signs in. */
async function logIn(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Login", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 120_000 });
}

/*
 * A log out that destroys local data empties the database, which then opens
 * again. A sign-in needs it: the install's device key is stored there, and a
 * sign-in is refused on the device, with no request, while it is not open.
 * Login was offered throughout, so a press before the database was back
 * showed "Authentication failed.", for as long as the reopening took.
 */
test("a login pressed while the emptied database reopens waits for it", async ({
  context,
  page,
}) => {
  test.setTimeout(240_000);
  await createSyncedAccount(page);
  const challenges: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.origin === SIGNED_IN_API_URL &&
      url.pathname === "/auth/challenge"
    ) {
      challenges.push(url.pathname);
    }
  });
  await openIdentityManager(page);
  await expectSynced(page);
  // The reopening starts a worker that fetches SQLite again; holding that
  // fetch holds the database closed. It is held only from here, once the
  // page's own database is open.
  const reopening = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await context.route("**/sqlite3.wasm", async (route) => {
    reopening.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await logOutDestroyingLocalData(page);
    await reopening.promise;
    await page.getByRole("button", { name: "Login", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Logging in..." }),
    ).toBeVisible();
    // Long enough for the refusal the press used to get at once.
    await page.waitForTimeout(2_000);
    await expect(page.getByText("Authentication failed.")).toHaveCount(0);
    expect(challenges).toEqual([]);
  } finally {
    release.resolve();
    // Once the held fetch has gone on its way.
    await context.unrouteAll({ behavior: "wait" });
  }
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 120_000 });
  expect(challenges).toHaveLength(1);
});

test("signing in again after destroying local data keeps the account's one Contacts folder", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const activity = await createSyncedAccount(page);

  await openIdentityManager(page);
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
