import type { Locator, Page } from "@playwright/test";

const HEADER_ACTIONS = {
  document: /^Document actions: /u,
  folder: /^Folder actions: /u,
} as const;

/**
 * Opens Get Info for Explorer's open folder or document. Get Info is a
 * menu-only action, so it is reached from the header's ⋮ menu rather than the
 * toolbar.
 */
export async function openHeaderGetInfo(
  scope: Page | Locator,
  target: keyof typeof HEADER_ACTIONS,
): Promise<void> {
  await scope
    .getByRole("button", { name: HEADER_ACTIONS[target] })
    .first()
    .click();
  // The menu portals to the document body, outside a window scope.
  const page = "page" in scope ? scope.page() : scope;
  await page
    .locator(".menu")
    .last()
    .getByRole("button", { name: "Get Info", exact: true })
    .click();
}
