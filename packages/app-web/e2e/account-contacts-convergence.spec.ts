import { expect, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "./createFirstIdentity";
import { expectSynced, pairPhone } from "./pairedDevice";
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
 * These run the ways a fresh install joins an account that already has
 * Contacts: signing in again after destroying the device's data, pairing, and
 * the recovery phrase, on a device closed before its first downloads arrived.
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

/**
 * From Identity Manager, with no navigation of its own. The device keys go with
 * the data, so the button says what a press now does: it never says Login, not
 * even while the emptied database opens again.
 */
async function logOutDestroyingLocalData(page: Page): Promise<void> {
  await watchForLogin(page);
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
  await expect(addThisDevice(page)).toBeVisible({ timeout: 30_000 });
}

/** The page's only sign-in button once its device keys are gone. */
function addThisDevice(page: Page) {
  return page.getByRole("button", { name: "Add This Device", exact: true });
}

/** Counts a Login button that was on the page only for a moment, too. */
async function watchForLogin(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen = window as typeof window & { loginButtonsSeen?: number };
    seen.loginButtonsSeen = 0;
    new MutationObserver(() => {
      for (const button of document.querySelectorAll("button")) {
        if (button.textContent?.trim() === "Login")
          seen.loginButtonsSeen = (seen.loginButtonsSeen ?? 0) + 1;
      }
    }).observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
}

async function expectNoLoginSeen(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () =>
        (window as typeof window & { loginButtonsSeen?: number })
          .loginButtonsSeen,
    ),
  ).toBe(0);
}

/** One press, with no reload since the log out, signs in. */
async function signInAgain(page: Page): Promise<void> {
  await addThisDevice(page).click();
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 120_000 });
  await expectNoLoginSeen(page);
}

/*
 * A log out that destroys local data empties the database, which then opens
 * again. A sign-in needs it: the install's device key is stored there, and a
 * sign-in is refused on the device, with no request, while it is not open.
 * The button is offered throughout, so a press before the database was back
 * showed "Authentication failed.", for as long as the reopening took. The page
 * cannot read yet that the device key is gone, and one press must do all the
 * same.
 */
test("a sign-in pressed while the emptied database reopens waits for it", async ({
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
    await addThisDevice(page).click();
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
  await expectNoLoginSeen(page);
});

test("signing in again after destroying local data keeps the account's one Contacts folder", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const activity = await createSyncedAccount(page);

  await openIdentityManager(page);
  await logOutDestroyingLocalData(page);
  await signInAgain(page);
  await page.goto("/");
  await expectSynced(page);

  expect(activity.folderUploads).toHaveLength(1);
  expect(activity.syncFailures).toEqual([]);
  await expectOneContactsFolder(page);
  await expectOneSelfContact(page);
});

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

/** Joins with the phrase, gets no document's content, and loses its session. */
async function interruptFirstStart(page: Page, phrase: string): Promise<void> {
  const context = page.context();
  const contents = /\/documents\/(pulls\/query|[^/]+\/sync)$/u;
  await context.route(contents, (route) => route.abort());
  await page.goto("/app/identity-manager");
  const restore = { exact: true, name: "Restore identity" };
  await page.getByRole("button", restore).first().click({ timeout: 60_000 });
  await page
    .getByRole("textbox", { name: "Recovery passphrase" })
    .first()
    .fill(phrase);
  const added = page.waitForResponse(
    (response) =>
      response.url() === `${SIGNED_IN_API_URL}/auth/device-state` &&
      response.request().method() === "PUT" &&
      response.ok(),
  );
  await page.getByRole("button", { name: "Restore from passphrase" }).click();
  await added;
  await openIdentityManager(page);
  await context.unrouteAll({ behavior: "ignoreErrors" });
  // Before the next page load, so that the page left cannot store it again.
  await page.addInitScript(() => {
    if (sessionStorage.getItem("session-lost")) return;
    sessionStorage.setItem("session-lost", "yes");
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("tearleads.local-session:"))
        localStorage.removeItem(key);
    }
  });
}

test("a device closed before its first downloads signs in by itself and uses the account's Contacts folder", async ({
  browser,
  page,
}) => {
  test.setTimeout(420_000);
  await createSyncedAccount(page);
  await page.goto("/app/identity-manager/recovery-key");
  const phrase = await revealRecoveryPassphrase(page);
  const device = await browser.newContext({ baseURL: SIGNED_IN_APP_URL });
  try {
    const restored = await device.newPage();
    const activity = watchInstall(restored);
    await interruptFirstStart(restored, phrase);
    await openIdentityManager(restored);
    await restored.goto("/");
    await expectSynced(restored);

    expect(activity.folderUploads).toEqual([]);
    expect(activity.syncFailures).toEqual([]);
    await expectOneContactsFolder(restored);
    await expectOneSelfContact(restored);
  } finally {
    await device.close();
  }
});

/**
 * The slot a first launch derives for Contacts before its account exists:
 * the one keyed by the root signing key, read from the recovery passphrase.
 */
async function earlierContactsSlot(page: Page): Promise<string> {
  // Loaded here, not with the spec: the slot definitions import the SDK's
  // build output, which is not there yet when CI lists the specs to choose
  // its browsers.
  const { deriveUserSystemContainers, findUserSystemContainer } = await import(
    "@tearleads/app-domain/stores/systemContainers"
  );
  const { generateIdentityKeyPairsFromSeedPhrase } = await import(
    "@tearleads/crypto"
  );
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
    await paired.goto("/app/contacts");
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
