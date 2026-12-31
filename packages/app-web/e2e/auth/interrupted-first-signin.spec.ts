import { expect, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";
import { apiResponse } from "../explorer/signedInGetInfo";
import { SIGNED_IN_API_URL, SIGNED_IN_APP_URL } from "../signedInServer";

test.use({ baseURL: SIGNED_IN_APP_URL, viewport: { width: 390, height: 844 } });

function readPersistedSessionEnvelope(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((candidate) =>
      candidate.startsWith("tearleads.local-session:"),
    );
    return key ? localStorage.getItem(key) : null;
  });
}

async function logoutAndExpectSignedOutAcrossReload(page: Page): Promise<void> {
  await page.goto("/app/identity-manager");
  const logoutButton = page.getByRole("button", { name: "Log Out" }).first();
  await expect(logoutButton).toBeVisible({ timeout: 30_000 });
  const sessionBeforeLogout = await readPersistedSessionEnvelope(page);
  expect(sessionBeforeLogout).not.toBeNull();
  const confirmLogout = page
    .getByRole("dialog")
    .getByRole("button", { name: "Log Out" });
  // Clicking Log Out before the local DB finishes opening can have the
  // scope-keyed confirmation dialog close when the DB scope settles; retry
  // opening until the dialog stays visible.
  await expect(async () => {
    await logoutButton.click();
    await expect(confirmLogout).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });

  const loggedOut = apiResponse(page, "POST", /^\/auth\/logout$/u);
  await confirmLogout.click();
  await loggedOut;
  await expect(page.getByRole("button", { name: "Log Out" })).toHaveCount(0);
  await expect
    .poll(() => readPersistedSessionEnvelope(page), { timeout: 10_000 })
    .not.toBe(sessionBeforeLogout);

  let postLogoutAuthRequests = 0;
  const trackAuth = (request: { url: () => string }) => {
    const url = new URL(request.url());
    if (
      url.origin === SIGNED_IN_API_URL &&
      (url.pathname === "/auth/challenge" || url.pathname === "/auth/verify")
    ) {
      postLogoutAuthRequests += 1;
    }
  };
  page.on("request", trackAuth);
  try {
    // Load Contacts first so the test waits until the local SQLite database
    // and system bootstrap have both settled after reload, ensuring the
    // autopilot would have fired if logout had not cleared pendingInitialSignIn.
    await page.goto("/app/contacts");
    await expect(page.getByRole("button", { name: /Bob/ }).first()).toBeVisible(
      { timeout: 30_000 },
    );
    await page.goto("/app/identity-manager");
    await page.getByRole("button", { name: "General", exact: true }).click();
    await expect(page.getByText("Registered", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByRole("button", { name: "Login", exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Log Out" })).toHaveCount(0);
    await expect(
      page.getByText("Sign in to share your identity link."),
    ).toBeVisible({ timeout: 30_000 });
    expect(postLogoutAuthRequests).toBe(0);
  } finally {
    page.off("request", trackAuth);
  }
}

test("reload between registration and sign-in finishes signing in, and logout stays signed out", async ({
  context,
  page,
}) => {
  test.setTimeout(90_000);

  // Hold the first /auth/verify so the navigation happens after
  // POST /auth/register has committed and persisted the signed-out session.
  const verifyHeld = Promise.withResolvers<void>();
  const releaseVerify = Promise.withResolvers<void>();
  let held = false;
  await context.route("**/auth/verify", async (route) => {
    if (held) {
      await route.continue();
      return;
    }
    held = true;
    verifyHeld.resolve();
    await releaseVerify.promise;
    await route.abort().catch(() => undefined);
  });

  try {
    const registered = apiResponse(page, "POST", /^\/auth\/register$/u);
    await page.goto("/app/explorer");
    await createFirstIdentity(page);
    await registered;
    await verifyHeld.promise;

    // Wait for the registered (signed-out) session record to land in storage
    // so the reload exercises the persisted pendingInitialSignIn recovery path.
    await expect
      .poll(() => readPersistedSessionEnvelope(page), { timeout: 10_000 })
      .not.toBeNull();

    // Register before navigating so a fast post-reload /auth/verify cannot
    // race past waitForResponse; the held first attempt aborts and never 200s.
    const signedInAfterReload = apiResponse(page, "POST", /^\/auth\/verify$/u);
    await page.goto("/app/contacts");
    releaseVerify.resolve();
    await signedInAfterReload;

    // Sign-in completes on the reloaded page, sync finishes, and the chosen
    // account name replaces the default "You" self contact.
    await expect(page.getByRole("button", { name: /Bob/ }).first()).toBeVisible(
      { timeout: 60_000 },
    );
    await expect(
      page.getByRole("button", { name: "All changes synced" }),
    ).toBeVisible({ timeout: 60_000 });
  } finally {
    releaseVerify.resolve();
  }

  await logoutAndExpectSignedOutAcrossReload(page);
});
