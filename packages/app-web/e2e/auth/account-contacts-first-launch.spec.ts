import { expect, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";
import { SIGNED_IN_API_URL, SIGNED_IN_APP_URL } from "../signedInServer";
import { watchInstall } from "./accountContactsConvergence";
import { expectSynced, pairPhone } from "./pairedDevice";
import { revealRecoveryPassphrase } from "./recoveryQrCamera";

/*
 * A first launch makes Contacts before the account exists, on the earlier
 * root-signing-key slot, and must upload it on the current slot once the
 * account is registered so every subsequent install converges on it. The
 * folder keeps what it held, and the list the user is looking at never
 * empties while it moves.
 */

test.use({
  baseURL: SIGNED_IN_APP_URL,
  viewport: { width: 1280, height: 900 },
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
