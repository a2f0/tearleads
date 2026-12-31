import { expect, type Page } from "@playwright/test";
import { SIGNED_IN_API_URL } from "../signedInServer";

/** The requests that bring what the account's documents hold. */
const CONTENTS = /\/documents\/(pulls\/query|[^/]+\/sync)$/u;

/**
 * Joins an account with its phrase and closes the page before any document's
 * content arrives. The install is a signed-in device of the account then, and
 * cannot finish its bootstrap. The next page finds no stored session.
 */
export async function interruptFirstStart(
  page: Page,
  phrase: string,
): Promise<void> {
  const context = page.context();
  let withheld = 0;
  const delivered: string[] = [];
  page.on("response", (response) => {
    if (CONTENTS.test(response.url())) delivered.push(response.url());
  });
  await context.route(CONTENTS, async (route) => {
    withheld += 1;
    await route.abort();
  });
  await page.goto("/app/identity-manager");
  const restore = { exact: true, name: "Restore identity" };
  await page.getByRole("button", restore).first().click({ timeout: 60_000 });
  await page
    .getByRole("textbox", { name: "Recovery passphrase" })
    .first()
    .fill(phrase);
  const added = page.waitForResponse(
    (response) =>
      response.url() === `${SIGNED_IN_API_URL}/auth/device-state` &&
      response.request().method() === "PUT" &&
      response.ok(),
  );
  await page.getByRole("button", { name: "Restore from passphrase" }).click();
  await added;
  await page.goto("/app/identity-manager");
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => withheld, { timeout: 60_000 }).toBeGreaterThan(0);

  // A page still open would fetch what was withheld, and store its session.
  await page.goto("about:blank");
  await context.unrouteAll({ behavior: "wait" });
  expect(delivered).toEqual([]);
  await page.addInitScript(() => {
    if (sessionStorage.getItem("session-lost")) return;
    sessionStorage.setItem("session-lost", "yes");
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("tearleads.local-session:"))
        localStorage.removeItem(key);
    }
  });
}
