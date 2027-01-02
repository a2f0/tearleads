import { expect, type Locator, type Page } from "@playwright/test";
import { apiResponse } from "./explorer/signedInGetInfo";

export async function switchToWindowedDesktop(page: Page): Promise<void> {
  await page
    .locator(".pane:not(.pane-hidden), .routed-pane")
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
  const pane = visiblePane(page);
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

/** The desktop, or one of the demo's two. */
export function visiblePane(page: Page, side?: "left" | "right"): Locator {
  const sideClass = side ? `.pane-${side}` : "";
  return page.locator(`${sideClass}.pane:not(.pane-hidden)`).first();
}

/** The window of one app, by its title. */
export function appWindow(page: Page, name: string): Locator {
  return visiblePane(page).getByRole("region", { exact: true, name });
}

/** Opens an app's window from the menu at the foot of the desktop. */
export async function openFromFooterMenu(
  page: Page,
  name: string,
): Promise<void> {
  await page.locator(".pane-footer-menu-button").first().click();
  await page
    .locator(".menu")
    .getByRole("button", { name, exact: true })
    .click();
}

/** A desktop whose only window is Explorer. */
export async function openExplorerWindow(page: Page): Promise<Locator> {
  await openWindowedDesktop(page);
  await openFromFooterMenu(page, "Explorer");
  const window = page.locator(".window").first();
  await expect(window).toBeVisible({ timeout: 30_000 });
  return window;
}

/** Identity Manager's recovery key view, in a window of a desktop. */
export async function openIdentityManagerWindow(page: Page): Promise<Locator> {
  await page.goto("/app/identity-manager/recovery-key");
  await page
    .getByRole("button", { name: "Switch to windowed layout" })
    .first()
    .click();
  return page.getByRole("region", { exact: true, name: "Identity Manager" });
}

/** Explorer in a large desktop, opened from its context menu. */
export async function openExplorerFromDesktop(page: Page): Promise<{
  explorerWindow: Locator;
  toolbar: Locator;
}> {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openWindowedDesktop(page);
  const pane = visiblePane(page);
  await expect(pane).toBeVisible({ timeout: 30_000 });
  await pane.click({ button: "right", position: { x: 120, y: 120 } });
  await page.getByRole("button", { name: "Explorer" }).first().click();

  const explorerWindow = page.locator(".window").first();
  const toolbar = explorerWindow.locator(".window-toolbar");
  await expect(
    toolbar.getByRole("button", { name: "New Document" }),
  ).toBeVisible({ timeout: 30_000 });
  return { explorerWindow, toolbar };
}

export async function openWindowedDesktop(page: Page): Promise<void> {
  await page.goto("/");
  await switchToWindowedDesktop(page);
  // These tests open their own windows, starting from an empty desktop.
  const pane = visiblePane(page);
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
