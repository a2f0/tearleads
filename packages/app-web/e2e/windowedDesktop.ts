import { expect, type Locator, type Page } from "@playwright/test";
import { apiResponse } from "./explorer/signedInGetInfo";

export async function switchToWindowedDesktop(page: Page): Promise<void> {
  await page
    .locator(".pane:not(.pane-hidden), .routed-pane")
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
  const pane = page.locator(".pane:not(.pane-hidden)").first();
  const switchButton = page.getByRole("button", {
    name: "Switch to windowed layout",
    exact: true,
  });
  await expect(async () => {
    if (!(await pane.isVisible()) && (await switchButton.isVisible())) {
      await switchButton.click({ timeout: 10_000 });
    }
    await expect(pane).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(pane.locator(".pane-footer")).toBeVisible();
}

/** The window of one app, by its title. */
export function appWindow(page: Page, name: string): Locator {
  return page
    .locator(".pane:not(.pane-hidden)")
    .first()
    .getByRole("region", { exact: true, name });
}

export async function openWindowedDesktop(page: Page): Promise<void> {
  await page.goto("/");
  await switchToWindowedDesktop(page);
  // These tests open their own windows, starting from an empty desktop.
  const pane = page.locator(".pane:not(.pane-hidden)").first();
  const explorer = pane.getByRole("region", { name: "Explorer", exact: true });
  await expect(explorer).toBeVisible();
  await explorer.getByRole("button", { name: "Close window" }).click();
  await expect(pane.locator(".window")).toHaveCount(0);
}

export async function openSignedInWindowedDesktop(page: Page): Promise<void> {
  // Name the account while one surface asks for it. In windows every open
  // window shows the prompt, and the handler's click on the first one can
  // land behind the window a deep link brought to the front. Wait until
  // registration and its first sign-in finish before returning so the next
  // navigation cannot abort POST /auth/register after the server commits.
  const signedIn = apiResponse(page, "POST", /^\/auth\/verify$/u);
  await page.goto("/app/explorer");
  await expect(page.locator(".routed-pane-main tbody tr").first()).toBeVisible({
    timeout: 60_000,
  });
  await (await signedIn).finished();
  await switchToWindowedDesktop(page);
}
