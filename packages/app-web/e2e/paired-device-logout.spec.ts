import { expect, test } from "@playwright/test";
import { createFirstIdentity } from "./createFirstIdentity";
import { expectSynced, withPairedPhone } from "./pairedDevice";
import { SIGNED_IN_APP_URL } from "./signedInServer";

/*
 * A paired device holds no root signing key. The key it signs in with lives
 * in the local database, so a log out that kept "local data" would keep the
 * account's data under a session the device has just ended, and one that
 * wiped it would also take the device's key. Its log out therefore always
 * wipes: the dialog offers no choice to keep local data and says the device
 * has to be paired again, which is what pressing Login afterwards finds.
 */

test.use({
  baseURL: SIGNED_IN_APP_URL,
  viewport: { width: 1280, height: 900 },
});

test("a paired device's log out always wipes it and says it must be paired again", async ({
  browser,
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto("/");
  await createFirstIdentity(page);
  await expectSynced(page);

  await withPairedPhone(browser, page, async (paired) => {
    await paired.goto("/app/identity-manager");
    const logOut = paired.getByRole("button", { name: "Log Out" }).first();
    await expect(logOut).toBeVisible({ timeout: 60_000 });
    const dialog = paired.getByRole("dialog");
    // The dialog can close under the first click while the database scope
    // settles, so open it, read it and confirm it until that goes through.
    await expect(async () => {
      if (!(await dialog.isVisible())) await logOut.click({ timeout: 2_000 });
      await expect(dialog.getByText(/permanently destroyed/u)).toContainText(
        "pair this device again or restore your recovery key",
        { timeout: 2_000 },
      );
      expect(await dialog.getByRole("checkbox").count()).toBe(0);
      await dialog
        .getByRole("button", { name: "Log Out" })
        .click({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });

    // At this width Identity Manager lists its sections first.
    await paired
      .getByRole("button", { name: "General", exact: true })
      .click({ timeout: 60_000 });
    const login = paired.getByRole("button", { name: "Login", exact: true });
    await expect(login).toBeVisible({ timeout: 60_000 });
    await expect(paired.getByText("Signed out", { exact: true })).toBeVisible();
    // The wipe took the device key, so the device cannot sign itself in.
    await login.click();
    await expect(
      paired.getByText(/pair this device again from a signed-in device/u),
    ).toBeVisible({ timeout: 60_000 });
    await expect(paired.getByRole("button", { name: "Log Out" })).toHaveCount(
      0,
    );
  });
});
