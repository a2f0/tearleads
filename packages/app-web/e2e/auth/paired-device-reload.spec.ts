import { expect, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";
import { SIGNED_IN_API_URL, SIGNED_IN_APP_URL } from "../signedInServer";
import { expectSynced, pairPhone } from "./pairedDevice";

/*
 * A device added by pairing holds its account's public root keys and its own
 * device key, never the root signing key. It signed in and synced after
 * pairing, but a reload (an app restart on Android) left it on "Signing you
 * in" for good, sending no sign-in request: pairing signs in before it stores
 * the identity, so the session was never stored for a reload to restore, and
 * nothing signed an install without a root signing key back in.
 *
 * This reloads a paired device with the session pairing stored, which has to
 * be able to sign what the device writes, and then with no stored session,
 * where it has to sign in with its device key.
 */

test.use({
  baseURL: SIGNED_IN_APP_URL,
  viewport: { width: 1280, height: 900 },
});

const SESSION_RECORD_PREFIX = "tearleads.local-session:";
const PAIRED_NOTE = "Written on the paired device";

/**
 * Contacts lists the account's self contact and sync has nothing left to do,
 * where the stuck device showed only the sign-in panel.
 */
async function expectSignedIn(page: Page): Promise<void> {
  await expect(
    page.getByRole("button", { name: "Bob", exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expectSynced(page);
  await expect(page.getByText("Signing you in")).toHaveCount(0);
}

/**
 * A note written on `author` reaches the account's other device. A restored
 * session was opened by no key the page holds, and a paired device has no
 * root signing key to sign with instead.
 */
async function expectNoteSyncs(author: Page, reader: Page): Promise<void> {
  await author.goto("/app/notes");
  await author
    .getByRole("button", { name: "No notes. Create one", exact: true })
    .click({ timeout: 60_000 });
  await author.getByRole("textbox", { name: "Notes editor" }).click();
  await author.keyboard.type(PAIRED_NOTE);
  await expectSynced(author);
  await reader.goto("/app/notes");
  await expect(reader.getByText(PAIRED_NOTE).first()).toBeVisible({
    timeout: 60_000,
  });
}

function storedSessionRecords(page: Page): Promise<string[]> {
  return page.evaluate(
    (prefix) =>
      Object.keys(localStorage).filter((key) => key.startsWith(prefix)),
    SESSION_RECORD_PREFIX,
  );
}

/** The `/auth/*` paths the page requests from now on. */
function watchAuthRequests(page: Page): string[] {
  const paths: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === SIGNED_IN_API_URL && url.pathname.startsWith("/auth/")) {
      paths.push(url.pathname);
    }
  });
  return paths;
}

test("a paired device is signed in and syncing again after a reload, with or without its stored session", async ({
  browser,
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto("/");
  await createFirstIdentity(page);
  await expectSynced(page);

  const phone = await browser.newContext({
    baseURL: SIGNED_IN_APP_URL,
    viewport: { width: 390, height: 844 },
  });
  try {
    const paired = await phone.newPage();
    await pairPhone(page, paired);
    // The session pairing signed in with is stored, so a reload has one to
    // restore.
    await expect
      .poll(() => storedSessionRecords(paired), { timeout: 30_000 })
      .toHaveLength(1);
    await expectSynced(paired);

    const authRequests = watchAuthRequests(paired);
    await paired.goto("/app/contacts");
    await expectSignedIn(paired);
    await expectNoteSyncs(paired, page);
    // The restored session accounts for it: no sign-in was needed.
    expect(authRequests).not.toContain("/auth/challenge");
    expect(authRequests).not.toContain("/auth/verify");

    // With no stored session (cleared before the app starts), the device
    // signs in again by itself. It holds no root signing key, so only its
    // device key can have answered the challenge.
    await phone.addInitScript((prefix) => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(prefix)) localStorage.removeItem(key);
      }
    }, SESSION_RECORD_PREFIX);
    const verified = paired.waitForResponse(
      (response) => {
        const url = new URL(response.url());
        return (
          url.origin === SIGNED_IN_API_URL &&
          url.pathname === "/auth/verify" &&
          response.ok()
        );
      },
      { timeout: 90_000 },
    );
    await paired.goto("/app/contacts");
    await verified;
    await expectSignedIn(paired);
    expect(authRequests).not.toContain("/auth/register");
  } finally {
    await phone.close();
  }
});
