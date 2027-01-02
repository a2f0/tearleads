import { expect, test } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";
import {
  hasNoHorizontalScroll,
  installRecoveryQrCamera,
  withSecondPhone,
} from "./recoveryQrCamera";

test("a second device scans the displayed recovery QR into its restore form", async ({
  browser,
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  await withSecondPhone({ baseURL, browser, page }, async (phone) => {
    const { page: phonePage, phrase, source } = phone;
    await createFirstIdentity(phonePage);
    await expect(
      phonePage.getByRole("button", { name: "QR Code for Recovery Key" }),
    ).toBeVisible({ timeout: 30_000 });
    await phonePage.getByRole("tab", { name: "Recovery", exact: true }).click();
    await installRecoveryQrCamera(phonePage, source);
    await phonePage.getByRole("button", { name: "Scan QR Code" }).click();
    await expect(
      phonePage.getByRole("textbox", { name: "Restore passphrase" }),
    ).toHaveValue(phrase);
    await expect(phonePage.getByLabel("Recovery QR code camera")).toHaveCount(
      0,
    );
    await expect(
      phonePage.getByRole("button", { name: "Restore from Passphrase" }),
    ).toBeEnabled();
    expect(await hasNoHorizontalScroll(phonePage)).toBe(true);
  });
});
