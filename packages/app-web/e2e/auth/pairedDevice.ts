import { type Browser, expect, type Page } from "@playwright/test";
import { SIGNED_IN_APP_URL } from "../signedInServer";

/*
 * Steps the specs that pair a second device share: both run against the
 * signed-in server (see signedInServer.ts), with a signed-in page and a
 * second browser context that pairs with its account.
 */

const SYNCED = "All changes synced";

/** The sync tray reports nothing pending or failed, and keeps reporting it. */
export async function expectSynced(page: Page): Promise<void> {
  const tray = page.locator(".sync-status-indicator").first();
  await expect(tray).toHaveAttribute("title", SYNCED, { timeout: 90_000 });
  // A refused write shows up a moment after the first quiet reading.
  await page.waitForTimeout(3_000);
  await expect(tray).toHaveAttribute("title", SYNCED, { timeout: 30_000 });
}

/**
 * Pairs the phone with the account the signed-in page holds. The page's sync
 * tray must read synced first: the Pair Device dialog needs a signed-in
 * session to manage devices.
 */
export async function pairPhone(page: Page, phonePage: Page): Promise<void> {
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

/**
 * Runs `run` on a phone-sized device paired with the account `page` holds,
 * once that device has synced, and closes the device afterwards.
 */
export async function withPairedPhone(
  browser: Browser,
  page: Page,
  run: (paired: Page) => Promise<void>,
): Promise<void> {
  const phone = await browser.newContext({
    baseURL: SIGNED_IN_APP_URL,
    viewport: { width: 390, height: 844 },
  });
  try {
    const paired = await phone.newPage();
    await pairPhone(page, paired);
    await expectSynced(paired);
    await run(paired);
  } finally {
    await phone.close();
  }
}
