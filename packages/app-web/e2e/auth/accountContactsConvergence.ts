import { expect, type Page } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";
import { SIGNED_IN_API_URL } from "../signedInServer";
import { expectSynced } from "./pairedDevice";

export interface InstallActivity {
  /** Folders this install created on the API. */
  readonly folderUploads: string[];
  /** Sync failures this install logged. */
  readonly syncFailures: string[];
}

export function watchInstall(page: Page): InstallActivity {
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

export async function expectOneSelfContact(page: Page): Promise<void> {
  await page.goto("/app/contacts");
  const self = page.getByRole("button", { name: "Bob", exact: true });
  await expect(self.first()).toBeVisible({ timeout: 60_000 });
  await expect(self).toHaveCount(1);
}

/** Explorer's root lists the account's Contacts folder once. */
export async function expectOneContactsFolder(page: Page): Promise<void> {
  const contacts = page.getByRole("button", { name: "Actions for Contacts" });
  await expect(contacts.first()).toBeVisible({ timeout: 60_000 });
  await expect(contacts).toHaveCount(1);
}

/** A new identity whose Contacts folder and self contact reached the API. */
export async function createSyncedAccount(
  page: Page,
): Promise<InstallActivity> {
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
export async function openIdentityManager(page: Page): Promise<void> {
  await page.goto("/app/identity-manager");
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 30_000 });
}
