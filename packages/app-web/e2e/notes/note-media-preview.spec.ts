import { expect, test } from "@playwright/test";
import { expectPlays, longXml, silentSound } from "../mediaFixtures";
import { attachToNewNote } from "./noteAttachments";

// Whatever the Blob Browser previews, a note's attachment previews too.
test("a note plays an attached sound and shows an attached text", async ({
  page,
}) => {
  await attachToNewNote(page, silentSound("harbor-bell.wav"));
  await page.getByRole("button", { name: "Open harbor-bell.wav" }).click();
  const preview = page.getByRole("dialog");
  await expectPlays(preview.getByLabel("harbor-bell.wav", { exact: true }));
  await preview.getByRole("button", { name: "Close preview" }).click();

  const feed = longXml("feed.xml");
  await page.locator(".note-document-file-input").setInputFiles(feed);
  await page.getByRole("button", { name: "Open feed.xml" }).click();
  await expect(preview.getByText("<entry>1</entry>")).toBeInViewport();
  // The text scrolls inside the preview, under the bar that closes it.
  const text = preview.locator(".text-preview");
  await text.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(text).not.toHaveJSProperty("scrollTop", 0);
  await expect(
    preview.getByRole("button", { name: "Close preview" }),
  ).toBeInViewport();
});
