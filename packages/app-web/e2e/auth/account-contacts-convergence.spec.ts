import { expect, test } from "@playwright/test";
import { SIGNED_IN_API_URL, SIGNED_IN_APP_URL } from "../signedInServer";
import {
  createSyncedAccount,
  expectOneContactsFolder,
  expectOneSelfContact,
  openIdentityManager,
  watchInstall,
} from "./accountContactsConvergence";
import { interruptFirstStart } from "./interruptedFirstStart";
import { expectSynced, pairPhone } from "./pairedDevice";
import { revealRecoveryPassphrase } from "./recoveryQrCamera";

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
 * Contacts via pairing or recovery phrase, including a device closed before
 * its first downloads arrived. See sibling specs for local-data relogin and
 * first-launch slot convergence.
 */

test.use({
  baseURL: SIGNED_IN_APP_URL,
  viewport: { width: 1280, height: 900 },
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
    const signIn = restored.waitForRequest(
      `${SIGNED_IN_API_URL}/auth/challenge`,
    );
    await openIdentityManager(restored);
    await signIn;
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
