import type { Page } from "@playwright/test";

/**
 * Turns on tray apps that start off, such as the Theme Switch and Keyboard
 * Shortcuts, as the user would in Settings > System Tray, for a spec that
 * drives them. Call it before the page's first navigation.
 */
export async function enableTrayApps(
  page: Page,
  ids: readonly string[],
): Promise<void> {
  await page.addInitScript((enabled) => {
    localStorage.setItem(
      "tearleads.tray.disabled",
      JSON.stringify(enabled.map((id) => ({ enabled: id }))),
    );
  }, ids);
}
