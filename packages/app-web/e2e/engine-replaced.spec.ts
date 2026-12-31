import { expect, type Page, test } from "@playwright/test";
import { expectSynced, withPairedPhone } from "./auth/pairedDevice";
import { createFirstIdentity } from "./createFirstIdentity";
import { SIGNED_IN_APP_URL } from "./signedInServer";

/*
 * All tabs of a browser share one database engine, which runs in the tab that
 * opened first. When that tab closes, or the engine crashes, another one takes
 * over. It has the database and nothing else: not the documents that are open,
 * and not the sign-in. The tabs that stay have to give it both again, or their
 * edits are refused and sync stops without a word.
 */

test.use({
  baseURL: SIGNED_IN_APP_URL,
  viewport: { width: 1280, height: 900 },
});

const editor = (page: Page) =>
  page.getByRole("textbox", { name: "Notes editor" }).first();

async function typeAtEnd(page: Page, text: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}

/** Stops the tab's engine the way a crash does. */
async function crashEngine(page: Page): Promise<void> {
  const engines = page
    .workers()
    .filter((worker) => worker.url().includes("engine-worker.js"));
  expect(engines).toHaveLength(1);
  await engines[0]?.evaluate(() => {
    setTimeout(() => {
      throw new Error("stopped by the test");
    });
  });
}

/** Each page's edit is stored there and reaches the other. */
async function expectEditsBothWays(
  laptop: Page,
  phone: Page,
  before: string,
  [mine, theirs]: readonly [string, string],
): Promise<string> {
  await typeAtEnd(laptop, mine);
  await expect(editor(laptop)).toHaveValue(before + mine);
  await expect(editor(phone)).toHaveValue(before + mine, { timeout: 60_000 });
  await typeAtEnd(phone, theirs);
  const both = before + mine + theirs;
  await expect(editor(laptop)).toHaveValue(both, { timeout: 60_000 });
  await expectSynced(laptop);
  return both;
}

test("an open note is saved and synced after its engine is replaced", async ({
  browser,
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto("/");
  await createFirstIdentity(page);
  await expectSynced(page);

  await withPairedPhone(browser, page, async (phone) => {
    // A wide window opens a new note by itself when there is none.
    await page.goto("/app/notes");
    await typeAtEnd(page, "One.");
    await expectSynced(page);
    const laptop = await page.context().newPage();
    for (const reader of [laptop, phone]) {
      await reader.goto("/app/notes");
      await reader.getByText("One.").first().click({ timeout: 60_000 });
      await expect(editor(reader)).toHaveValue("One.");
    }

    let text = "One.";
    await test.step("the tab that ran the engine closes", async () => {
      await page.close();
      text = await expectEditsBothWays(laptop, phone, text, [" Two.", " 3."]);
    });
    await test.step("the engine of the only tab crashes", async () => {
      await crashEngine(laptop);
      text = await expectEditsBothWays(laptop, phone, text, [" Four.", " 5."]);
    });
    await laptop.reload();
    await expect(editor(laptop)).toHaveValue(text, { timeout: 60_000 });
  });
});
