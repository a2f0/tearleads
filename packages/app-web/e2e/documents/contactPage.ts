import { expect, type Locator, type Page } from "@playwright/test";

export function addresses(page: Page): Locator {
  return page.getByRole("region", { name: "Addresses", exact: true });
}

/** Creates a contact with a name only, and returns its address. */
export async function createContact(page: Page, name: string): Promise<string> {
  await page.goto("/app/contacts/new");
  await page.getByLabel("Nickname", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page).toHaveURL(/\/app\/contacts\/contact\/[^/]+$/u);
  await expect(
    page.getByRole("button", { name: "Edit", exact: true }),
  ).toBeVisible();
  await expect(addresses(page)).toHaveCount(0);
  return page.url();
}
