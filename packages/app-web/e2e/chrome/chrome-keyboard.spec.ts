import { expect, test } from "../appTest";
import { enableTrayApps } from "../trayApps";
import {
  openWindowedDesktop,
  switchToWindowedDesktop,
} from "../windowedDesktop";

test("bottom launcher searches, closes with Escape and returns focus to Menu", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: "Move launcher to bottom" }).click();
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  await menu.focus();
  await page.keyboard.press("Enter");
  const sheet = page.locator(".routed-pane-sheet");
  await expect(sheet).toHaveAttribute("data-open", "true");
  const search = sheet.getByRole("searchbox", { name: "Search apps" });
  await expect(search).toBeFocused();

  await page.keyboard.type("settin");
  await expect(sheet.locator(".routed-pane-sheet-tile").first()).toHaveText(
    "Settings",
  );
  // The first Escape clears the query; the second closes the launcher.
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(sheet).toHaveAttribute("data-open", "true");
  await page.keyboard.press("Escape");
  await expect(page.locator(".routed-pane-sheet")).toHaveAttribute(
    "data-open",
    "false",
  );
  await expect(menu).toBeFocused();
});

test("desktop launcher supports keyboard selection, dismissal and taskbar state", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWindowedDesktop(page);
  const launcher = page
    .locator(".pane:not(.pane-hidden) .pane-footer-menu-button")
    .first();
  await expect(launcher).toBeVisible({ timeout: 30_000 });
  await launcher.focus();
  await page.keyboard.press("Enter");
  const explorer = page
    .locator(".menu")
    .getByRole("button", { name: "Explorer", exact: true });
  await expect(explorer).toBeVisible();
  // The menu places itself from its measured size and re-places a frame later
  // (ResizeObserver) when its content grows, so one read can land between the
  // growth and the re-placement; poll until it sits above its trigger.
  await expect
    .poll(async () => {
      const menuBox = await page.locator(".menu").boundingBox();
      const triggerBox = await launcher.boundingBox();
      if (!menuBox || !triggerBox) {
        return null;
      }
      return triggerBox.y - (menuBox.y + menuBox.height);
    })
    .toBeGreaterThanOrEqual(0);
  await page.keyboard.press("End");
  await expect(
    page.locator(".menu button:not(:disabled)").last(),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".menu")).toHaveCount(0);
  await expect(launcher).toBeFocused();

  await page.keyboard.press("Enter");
  await explorer.focus();
  await page.keyboard.press("Enter");
  const window = page.locator(".window").first();
  await expect(window).toBeVisible();
  const task = page.getByRole("button", { name: "Activate Explorer window" });
  await expect(task).toHaveAttribute("aria-pressed", "true");
  await window
    .getByRole("button", { name: "Minimize window", exact: true })
    .click();
  await expect(task).toHaveAttribute("aria-pressed", "false");
  await task.click();
  await expect(window).toBeVisible();
  await expect(task).toHaveAttribute("aria-pressed", "true");
});

test("Tab leaves a popover through its trigger without cycling through a closed portal", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWindowedDesktop(page);
  const launcher = page
    .locator(".pane:not(.pane-hidden) .pane-footer-menu-button")
    .first();
  await expect(launcher).toBeVisible({ timeout: 30_000 });
  await launcher.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".menu")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.locator(".menu")).toHaveCount(0);
  const next = page
    .locator(".pane:not(.pane-hidden) .pane-footer-end button")
    .first();
  await expect(next).toBeFocused();
});

test("keyboard shortcuts tray opens via click and ?, fits the viewport, and restores focus on Escape", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await enableTrayApps(page, ["keyboard-shortcuts"]);
  await page.goto("/");
  await switchToWindowedDesktop(page);

  // Explorer's one-shot opening focus runs asynchronously after switching to
  // the windowed desktop and would otherwise race with the tray `?` shortcut.
  await expect(
    page
      .getByRole("region", { name: "Explorer", exact: true })
      .getByRole("searchbox", { name: "Search this folder" }),
  ).toBeFocused({ timeout: 30_000 });

  const trayButton = page
    .locator(".pane:not(.pane-hidden)")
    .getByRole("button", { name: "Keyboard shortcuts" });
  await expect(trayButton).toBeVisible({ timeout: 30_000 });

  await trayButton.click();
  const dialog = page.getByRole("dialog", { name: "Keyboard Shortcuts" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Explorer")).toBeVisible();
  await expect(dialog.getByText("Current app")).toBeVisible();
  await expect(dialog.getByText("Panes & Navigation")).toBeVisible();
  await expect(dialog.getByText("Lists, Tables & Grids")).toBeVisible();

  const dialogBox = await dialog.boundingBox();
  if (!dialogBox) {
    throw new Error("Expected visible keyboard shortcuts popover.");
  }
  expect(dialogBox.x).toBeGreaterThanOrEqual(0);
  expect(dialogBox.y).toBeGreaterThanOrEqual(0);
  expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(1440);
  expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(900);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trayButton).toBeFocused();

  await page.keyboard.press("?");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("?");
  await expect(dialog).toHaveCount(0);
  await expect(trayButton).toBeFocused();

  // Routed mobile layout keeps the popover inside the narrow viewport without
  // horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  const routedTrayButton = page.getByRole("button", {
    name: "Keyboard shortcuts",
  });
  await expect(routedTrayButton).toBeVisible();
  await routedTrayButton.click();
  await expect(dialog).toBeVisible();
  const mobileBox = await dialog.boundingBox();
  if (!mobileBox) {
    throw new Error("Expected visible mobile keyboard shortcuts popover.");
  }
  expect(mobileBox.x).toBeGreaterThanOrEqual(0);
  expect(mobileBox.x + mobileBox.width).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("pinned tablet left drawer bounces Tab back and forth with the main right content pane", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/app/explorer");

  const pane = page.locator(".routed-pane--tablet");
  await expect(pane).toBeVisible({ timeout: 30_000 });
  const main = pane.locator(".routed-pane-main");
  const searchBox = main.getByRole("searchbox", { name: "Search this folder" });
  await expect(searchBox).toBeVisible({ timeout: 30_000 });

  // Show Explorer's internal sidebar and pin the left navigation drawer.
  await page.getByRole("button", { name: "Show Sidebar" }).click();
  await expect(pane.locator(".routed-pane-sidebar")).toBeVisible();
  await page.getByRole("button", { name: "Expand navigation rail" }).click();

  const navRail = pane.locator('.routed-pane-nav-panel[aria-label="Apps"]');
  await expect(navRail).toBeVisible();
  const explorerLink = navRail.getByRole("link", { name: "Explorer" });
  await expect(explorerLink).toHaveAttribute("aria-current", "page");

  // Forward Tab bounces strictly between the pinned left drawer and Explorer's
  // primary item list in the right content pane (skipping the internal sidebar).
  const firstPrimaryItem = main
    .locator('[data-keyboard-pane-primary="true"] [data-keyboard-item-key]')
    .first();
  await expect(firstPrimaryItem).toBeVisible({ timeout: 30_000 });

  await explorerLink.focus();
  await expect(explorerLink).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(firstPrimaryItem).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(explorerLink).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(firstPrimaryItem).toBeFocused();

  // Preceding content controls (header actions button and folder search) remain
  // reachable via Shift+Tab, Shift+Tab from the first control bounces to the
  // rail, and Shift+Tab from the rail exits to surrounding shell chrome.
  const headerActionsButton = main.locator(
    ".mini-app-header .mini-app-row-actions-button",
  );
  await page.keyboard.press("Shift+Tab");
  await expect(headerActionsButton).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(searchBox).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(explorerLink).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(
    page.getByRole("button", { name: "Collapse navigation rail" }),
  ).toBeFocused();

  // Switch to Settings from the pinned left drawer with Enter: focus lands in
  // Settings' content pane, intermediate settings controls remain Tab-reachable,
  // and Shift+Tab from the first control bounces back to Settings in the rail.
  const settingsLink = navRail.getByRole("link", { name: "Settings" });
  await settingsLink.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/app\/display-properties/);

  const mountedSettingsLink = pane
    .locator('.routed-pane-nav-panel[aria-label="Apps"]')
    .getByRole("link", { name: "Settings" });
  await expect(mountedSettingsLink).toHaveAttribute("aria-current", "page");
  const generalTab = pane
    .locator(".routed-pane-main")
    .getByRole("tab", { name: "General" });
  await expect(generalTab).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(generalTab).not.toBeFocused();
  await expect
    .poll(() =>
      pane
        .locator(".routed-pane-main")
        .evaluate((element) => element.contains(document.activeElement)),
    )
    .toBe(true);

  await generalTab.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(mountedSettingsLink).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(generalTab).toBeFocused();
});

test("ArrowLeft and ArrowRight navigate Back and Forward outside editable and horizontal controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/app/explorer");

  const pane = page.locator(".routed-pane--tablet");
  await expect(pane).toBeVisible({ timeout: 30_000 });
  const main = pane.locator(".routed-pane-main");
  const searchBox = main.getByRole("searchbox", { name: "Search this folder" });
  await expect(searchBox).toBeVisible({ timeout: 30_000 });

  // Navigate Explorer -> Settings -> Favorites using the pinned rail.
  await page.getByRole("button", { name: "Expand navigation rail" }).click();
  await pane
    .locator('.routed-pane-nav-panel[aria-label="Apps"]')
    .getByRole("link", { name: "Settings" })
    .click();
  await expect(page).toHaveURL(/\/app\/display-properties/);
  await pane
    .locator('.routed-pane-nav-panel[aria-label="Apps"]')
    .getByRole("link", { name: "Favorites" })
    .click();
  await expect(page).toHaveURL(/\/app\/favorites/);

  // Focus a non-editable control and step Back (Favorites -> Settings).
  const favoritesLink = pane
    .locator('.routed-pane-nav-panel[aria-label="Apps"]')
    .getByRole("link", { name: "Favorites" });
  await favoritesLink.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(/\/app\/display-properties/);

  // On Settings' tablist, ArrowRight switches tabs rather than navigating Forward.
  const generalTab = pane
    .locator(".routed-pane-main")
    .getByRole("tab", { name: "General" });
  await expect(generalTab).toBeVisible();
  await generalTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(/\/app\/display-properties\/desktop/);

  // Step Back from the rail link through Settings back to Explorer.
  await pane
    .locator('.routed-pane-nav-panel[aria-label="Apps"]')
    .getByRole("link", { name: "Settings" })
    .focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(/\/app\/display-properties$/);
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(/\/app\/explorer/);

  // Inside Explorer's search input, ArrowLeft moves the caret instead of
  // navigating Back. Clear the query afterwards so Explorer's debounced folder
  // search does not filter out the folder rows before ArrowRight runs.
  const explorerSearch = pane
    .locator(".routed-pane-main")
    .getByRole("searchbox", { name: "Search this folder" });
  await expect(explorerSearch).toBeVisible({ timeout: 30_000 });
  await explorerSearch.focus();
  await page.keyboard.type("abc");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("x");
  await expect(explorerSearch).toHaveValue("abxc");
  await expect(page).toHaveURL(/\/app\/explorer/);
  await explorerSearch.fill("");
  await expect(explorerSearch).toHaveValue("");

  // Moving to an Explorer row button lets ArrowRight step Forward to Settings.
  const firstPrimaryItem = pane
    .locator(
      '.routed-pane-main [data-keyboard-pane-primary="true"] [data-keyboard-item-key]',
    )
    .first();
  await expect(firstPrimaryItem).toBeVisible({ timeout: 30_000 });
  await firstPrimaryItem.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(/\/app\/display-properties$/);
});
