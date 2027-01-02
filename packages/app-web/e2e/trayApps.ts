import { expect, type Locator, type Page } from "@playwright/test";
import { appWindow, openWindowedDesktop, visiblePane } from "./windowedDesktop";

// Where the app keeps the user's tray choices (appWindowingConfig).
const TRAY_STORAGE_KEY = "tearleads.tray.disabled";

/**
 * Turns on tray apps that start off, such as the Theme Switch and Keyboard
 * Shortcuts, as the user would in Settings > System Tray, for a spec that
 * drives them. Call it before the page's first navigation. It adds only apps
 * with no stored choice, so a reload keeps a choice the spec made since and
 * several calls add up.
 */
export async function enableTrayApps(
  page: Page,
  ids: readonly string[],
): Promise<void> {
  await page.addInitScript(
    ({ enabled, key }) => {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      const entries: unknown[] = Array.isArray(parsed) ? parsed : [];
      // A turned-off app is stored as its id, a turned-on one as { enabled }.
      const chosen = new Set(
        entries.map((entry) =>
          typeof entry === "object" && entry !== null && "enabled" in entry
            ? entry.enabled
            : entry,
        ),
      );
      const added = enabled.filter((id) => !chosen.has(id));
      if (added.length > 0) {
        localStorage.setItem(
          key,
          JSON.stringify([...entries, ...added.map((id) => ({ enabled: id }))]),
        );
      }
    },
    { enabled: [...ids], key: TRAY_STORAGE_KEY },
  );
}

/** Settings in a new desktop, opened from the tray at its System tray tab. */
export async function openSettingsFromTray(page: Page): Promise<Locator> {
  await openWindowedDesktop(page);
  await visiblePane(page)
    .getByRole("list", { name: "System tray" })
    .getByRole("button", { name: "Switch to iPad / mobile layout" })
    .click({ button: "right" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = appWindow(page, "Settings");
  await expect(
    settings.getByRole("tab", { name: "System tray" }),
  ).toHaveAttribute("aria-selected", "true");
  return settings;
}
