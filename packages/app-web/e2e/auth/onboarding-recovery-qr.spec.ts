import { expect, test } from "@playwright/test";
import {
  hasNoHorizontalScroll,
  installRecoveryQrCamera,
  pointCameraAtRecoveryQr,
  revealRecoveryPassphrase,
  withSecondPhone,
} from "./recoveryQrCamera";

test("a new phone restores its identity at onboarding from the recovery QR", async ({
  browser,
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  await withSecondPhone({ baseURL, browser, page }, async (phone) => {
    const { page: phonePage, phrase, source } = phone;
    await phonePage
      .getByRole("button", { name: "Restore identity", exact: true })
      .first()
      .click();
    await installRecoveryQrCamera(phonePage, source, { blank: true });
    await phonePage
      .getByRole("button", { name: "Restore from QR code" })
      .first()
      .click();

    // The open camera fits the phone before any code is in view.
    const camera = phonePage.getByLabel("Recovery QR code camera").first();
    await expect(camera).toBeVisible();
    const box = await camera.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    expect(await hasNoHorizontalScroll(phonePage)).toBe(true);

    await pointCameraAtRecoveryQr(phonePage);
    await expect(
      phonePage.getByRole("button", { name: "QR Code for Recovery Key" }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(phonePage.getByLabel("Recovery QR code camera")).toHaveCount(
      0,
    );
    expect(await revealRecoveryPassphrase(phonePage)).toBe(phrase);
    expect(await hasNoHorizontalScroll(phonePage)).toBe(true);
  });
});
