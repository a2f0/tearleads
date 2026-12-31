import { expect, type Page, test } from "@playwright/test";
import { SIGNED_IN_API_URL, SIGNED_IN_APP_URL } from "../signedInServer";
import {
  createSyncedAccount,
  expectOneContactsFolder,
  expectOneSelfContact,
  openIdentityManager,
} from "./accountContactsConvergence";
import { expectSynced } from "./pairedDevice";

/*
 * Signing in again after destroying local data must converge on the account's
 * single Contacts folder without creating a duplicate, and a sign-in pressed
 * while the emptied database is still reopening must wait for it instead of
 * failing immediately.
 */

test.use({
  baseURL: SIGNED_IN_APP_URL,
  viewport: { width: 1280, height: 900 },
});

/** The page's only sign-in button once its device keys are gone. */
function addThisDevice(page: Page) {
  return page.getByRole("button", { name: "Add This Device", exact: true });
}

/** Counts a Login button that was on the page only for a moment, too. */
async function watchForLogin(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen = window as typeof window & { loginButtonsSeen?: number };
    seen.loginButtonsSeen = 0;
    new MutationObserver(() => {
      for (const button of document.querySelectorAll("button")) {
        if (button.textContent?.trim() === "Login")
          seen.loginButtonsSeen = (seen.loginButtonsSeen ?? 0) + 1;
      }
    }).observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
}

async function expectNoLoginSeen(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () =>
        (window as typeof window & { loginButtonsSeen?: number })
          .loginButtonsSeen,
    ),
  ).toBe(0);
}

/**
 * From Identity Manager, with no navigation of its own. The device keys go with
 * the data, so the button says what a press now does: it never says Login, not
 * even while the emptied database opens again.
 */
async function logOutDestroyingLocalData(page: Page): Promise<void> {
  await watchForLogin(page);
  const logOut = page.getByRole("button", { name: "Log Out" }).first();
  const dialog = page.getByRole("dialog");
  // The dialog can close under the first click while the database scope
  // settles, so open it until it stays.
  await expect(async () => {
    if (!(await dialog.isVisible())) await logOut.click({ timeout: 2_000 });
    await dialog.getByRole("checkbox").uncheck({ timeout: 2_000 });
    await dialog
      .getByRole("button", { name: "Log Out" })
      .click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(addThisDevice(page)).toBeVisible({ timeout: 30_000 });
}

/** One press, with no reload since the log out, signs in. */
async function signInAgain(page: Page): Promise<void> {
  await addThisDevice(page).click();
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 120_000 });
  await expectNoLoginSeen(page);
}

/*
 * A log out that destroys local data empties the database, which then opens
 * again. A sign-in needs it: the install's device key is stored there, and a
 * sign-in is refused on the device, with no request, while it is not open.
 * The button is offered throughout, so a press before the database was back
 * showed "Authentication failed.", for as long as the reopening took. The page
 * cannot read yet that the device key is gone, and one press must do all the
 * same.
 */
test("a sign-in pressed while the emptied database reopens waits for it", async ({
  context,
  page,
}) => {
  test.setTimeout(240_000);
  await createSyncedAccount(page);
  const challenges: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.origin === SIGNED_IN_API_URL &&
      url.pathname === "/auth/challenge"
    ) {
      challenges.push(url.pathname);
    }
  });
  await openIdentityManager(page);
  await expectSynced(page);
  // The reopening starts a worker that fetches SQLite again; holding that
  // fetch holds the database closed. It is held only from here, once the
  // page's own database is open.
  const reopening = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await context.route("**/sqlite3.wasm", async (route) => {
    reopening.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await logOutDestroyingLocalData(page);
    await reopening.promise;
    await addThisDevice(page).click();
    await expect(
      page.getByRole("button", { name: "Logging in..." }),
    ).toBeVisible();
    // Long enough for the refusal the press used to get at once.
    await page.waitForTimeout(2_000);
    await expect(page.getByText("Authentication failed.")).toHaveCount(0);
    expect(challenges).toEqual([]);
  } finally {
    release.resolve();
    // Once the held fetch has gone on its way.
    await context.unrouteAll({ behavior: "wait" });
  }
  await expect(
    page.getByRole("button", { name: "Log Out" }).first(),
  ).toBeVisible({ timeout: 120_000 });
  expect(challenges).toHaveLength(1);
  await expectNoLoginSeen(page);
});

test("signing in again after destroying local data keeps the account's one Contacts folder", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const activity = await createSyncedAccount(page);

  await openIdentityManager(page);
  await logOutDestroyingLocalData(page);
  await signInAgain(page);
  await page.goto("/");
  await expectSynced(page);

  expect(activity.folderUploads).toHaveLength(1);
  expect(activity.syncFailures).toEqual([]);
  await expectOneContactsFolder(page);
  await expectOneSelfContact(page);
});
