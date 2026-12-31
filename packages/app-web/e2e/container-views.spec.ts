import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "./appTest";
import { clearStaleLocalState, restoreBackupArtifact } from "./backupRestore";
import { openHeaderGetInfo } from "./explorer/explorerGetInfo";

let artifactPath: string;
let folderId: string;
test.beforeAll(async ({ browserName }, testInfo) => {
  artifactPath = testInfo.outputPath(`container-view-${browserName}.tbu`);
  const builder = fileURLToPath(
    new URL(
      "../../app/test/container-view-seed/buildContainerViewSeed.ts",
      import.meta.url,
    ),
  );
  const { stdout } = await promisify(execFile)("bun", [builder, artifactPath]);
  folderId = JSON.parse(stdout.trim()).folderId;
});

async function assertNoPrimaryManagement(page: Page) {
  await expect(
    page.getByRole("combobox", { name: "Primary document", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: /^(Set|Change|Clear) primary document$/,
    }),
  ).toHaveCount(0);
}

async function openPrimaryDocumentSettings(
  page: Page,
  from: "contents" | "primary-view" = "contents",
) {
  await assertNoPrimaryManagement(page);
  if (from === "primary-view") {
    // The primary document's view has no folder header, so the folder's menu,
    // and Get Info with it, is under Contents.
    await page.getByRole("button", { name: "Contents", exact: true }).click();
  }
  await openHeaderGetInfo(page, "folder");
  await expect(page).toHaveURL(
    new RegExp(`/app/explorer/containers/${folderId}/info$`, "u"),
  );
  const general = page.getByRole("tab", { name: "General", exact: true });
  await general.click();
  await expect(general).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("combobox", { name: "Primary document", exact: true }),
  ).toBeEnabled();
}

async function choosePrimaryDocument(page: Page, title: string) {
  const primary = page.getByRole("combobox", {
    name: "Primary document",
    exact: true,
  });
  await primary.click();
  await page.getByRole("option", { name: title, exact: true }).click();
  await expect(primary).toContainText(title);
  await expect(primary).toBeEnabled();
  // Use the public folder route, including a fresh load of persisted metadata.
  await page.goto(`/app/explorer/containers/${folderId}`);
  // The folder opens on its primary document's view, or on its listing (with
  // the folder's own menu) when it has none.
  await expect(
    title === "None"
      ? page.getByRole("button", { name: /^Folder actions: /u })
      : page.getByRole("navigation", { name: "Container view", exact: true }),
  ).toBeVisible();
  await assertNoPrimaryManagement(page);
}

// The avatar opens its full-size photo in the image viewer, and the button
// that makes it clickable adds nothing to its size.
async function assertAvatarOpensViewer(page: Page, contact: Locator) {
  const open = contact.getByRole("button", {
    name: "View Avatar",
    exact: true,
  });
  const [button, avatar] = await open.evaluate((element) => {
    const circle = element.querySelector(".document-avatar");
    if (!circle) throw new Error("The avatar button must hold the avatar");
    return [element, circle].map((node) => {
      const { height, width } = node.getBoundingClientRect();
      return { height, width };
    });
  });
  expect(avatar).toEqual({ height: 96, width: 96 });
  expect(button).toEqual(avatar);
  await expect(open.locator(".document-avatar")).toHaveCSS(
    "pointer-events",
    "none",
  );
  await open.click();
  const viewer = page.getByRole("dialog", {
    name: "Avatar for Ada Lovelace",
    exact: true,
  });
  await expect(viewer).toBeVisible();
  await expect
    .poll(() =>
      viewer
        .getByRole("img", { name: "Avatar for Ada Lovelace", exact: true })
        .evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(open).toBeFocused();
}

async function assertContactAndNotes(page: Page) {
  const contact = page.locator(".container-document-view");
  const notes = page.getByRole("region", { name: "Container notes" });
  await expect(
    contact.getByText("Ada Lovelace", { exact: true }),
  ).toBeVisible();
  await expect(contact.getByText("Ada", { exact: true })).toBeVisible();
  await expect(
    contact.getByRole("img", { name: "Avatar for Ada Lovelace" }),
  ).toBeVisible();
  await assertAvatarOpensViewer(page, contact);
  await expect(notes).toContainText("Existing note content 2.");
  await expect(notes).toContainText("Existing note content 3.");
  const contactBox = await contact
    .getByText("Ada Lovelace", { exact: true })
    .boundingBox();
  const notesBox = await notes.boundingBox();
  if (!contactBox || !notesBox)
    throw new Error("Contact and notes must have visible geometry");
  expect(notesBox.y).toBeGreaterThan(contactBox.y);
  expect(await notes.locator('[contenteditable="true"]').count()).toBe(0);
  const overflowing = await contact.evaluate(
    (element) => element.scrollWidth > element.clientWidth + 1,
  );
  expect(overflowing).toBe(false);
  await notes
    .getByRole("button", { name: "Open Meeting notes", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Notes editor", exact: true }),
  ).toBeEditable();
  await page.goto(`/app/explorer/containers/${folderId}`);
  await expect(
    page
      .locator(".container-document-view")
      .getByText("Ada Lovelace", { exact: true }),
  ).toBeVisible();
}

async function assertContactEditingSurvivesRefresh(page: Page) {
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const firstName = page.getByRole("textbox", {
    name: "First name",
    exact: true,
  });
  const lastName = page.getByRole("textbox", {
    name: "Last name",
    exact: true,
  });
  await firstName.fill("Augusta Ada");
  // Blur commits through the real SDK and triggers Explorer's list revision.
  await lastName.focus();
  await expect(page.locator(".container-document-view h2")).toHaveText(
    "Augusta Ada Lovelace",
  );
  await expect(firstName).toHaveValue("Augusta Ada");
  await expect(lastName).toBeFocused();
  await lastName.fill("Byron");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.locator(".container-document-view h2")).toHaveText(
    "Augusta Ada Byron",
  );
  await page.reload();
  await expect(page.locator(".container-document-view h2")).toHaveText(
    "Augusta Ada Byron",
  );
  // Restore the fixture through the same editor for the remaining scenarios.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await firstName.fill("Ada");
  await lastName.focus();
  await expect(page.locator(".container-document-view h2")).toHaveText(
    "Ada Byron",
  );
  await lastName.fill("Lovelace");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.locator(".container-document-view h2")).toHaveText(
    "Ada Lovelace",
  );
}

// An address of the folder's own contact opens in the contact's place, under
// the contact's name, and is on the folder's route.
async function assertAddressOpensInFolder(page: Page) {
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Add address", exact: true }).click();
  await page.getByLabel("Label", { exact: true }).fill("Home");
  await page.getByLabel("Street address", { exact: true }).fill("12 Square");
  await page.getByRole("button", { name: "Save address", exact: true }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const details = page.getByRole("button", { name: "Details / attribution" });
  await details.click();
  const address = page.getByRole("region", {
    name: "Home — attribution",
    exact: true,
  });
  const notes = page.getByRole("region", { name: "Container notes" });
  await expect(address).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/app/explorer/containers/${folderId}/rows/[^/]+$`, "u"),
  );
  await page.reload();
  await expect(address).toBeVisible();
  await expect(page.locator(".container-document-view h2").first()).toHaveText(
    "Ada Lovelace",
  );
  await expect(notes).toBeHidden();
  await page.goBack();
  await expect(details).toBeVisible();
  await expect(notes).toBeVisible();
}

// The folder's contents are on its route too, and switching to them and back
// adds no step to go back through. The count shows an added step only while
// nothing lies ahead in the history, so this runs before any going back.
async function assertContentsAreRouted(page: Page) {
  const files = page
    .getByRole("button", { name: "Supporting files", exact: true })
    .last();
  const steps = await page.evaluate(() => history.length);
  await page.getByRole("button", { name: "Contents", exact: true }).click();
  await expect(files).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/app/explorer/containers/${folderId}/contents$`, "u"),
  );
  await page.reload();
  await expect(files).toBeVisible();
  // The folder's own menu opens over its contents, not over its contact.
  await page.getByRole("button", { name: /^Folder actions: /u }).click();
  await expect(page.locator(".menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(files).toBeVisible();
  await expect(page).toHaveURL(/\/contents$/u);
  await page.getByRole("button", { name: "Contact view", exact: true }).click();
  await expect(page.locator(".container-document-view h2")).toHaveText(
    "Ada Lovelace",
  );
  expect(await page.evaluate(() => history.length)).toBe(steps);
}

async function assertDefaultNotesView(page: Page) {
  await openPrimaryDocumentSettings(page);
  await choosePrimaryDocument(page, "Follow-up notes");
  const view = page.locator(".container-document-view");
  const notes = page.getByRole("region", { name: "Container notes" });
  await expect(view.locator("h2")).toHaveText("Follow-up notes");
  await expect(notes).toContainText("Existing note content 2.");
  await expect(notes).toContainText("Existing note content 3.");
  await expect(
    page.getByRole("button", { name: "Contact view", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Contents", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Supporting files", exact: true }).last(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Notes view", exact: true }).click();
  await expect(notes).toContainText("Existing note content 3.");
  await openPrimaryDocumentSettings(page, "primary-view");
  await choosePrimaryDocument(page, "None");
  await expect(view).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Supporting files", exact: true }).last(),
  ).toBeVisible();
}

async function observeBrowserErrors(page: Page) {
  const errors: Array<{ message: string; url: string }> = [];
  page.on("pageerror", (error) =>
    errors.push({ message: error.message, url: page.url() }),
  );
  page.on("console", (message) => {
    if (message.type() === "error")
      errors.push({ message: message.text(), url: message.location().url });
  });
  await page.addInitScript(() => {
    window.addEventListener("securitypolicyviolation", (event) => {
      console.error(`CSP violation: ${event.effectiveDirective}`);
    });
  });
  return errors;
}

async function assertBrowserDiagnostics(
  errors: Awaited<ReturnType<typeof observeBrowserErrors>>,
  testInfo: TestInfo,
) {
  const path = testInfo.outputPath("browser-diagnostics.json");
  await writeFile(path, JSON.stringify(errors, null, 2));
  await testInfo.attach("browser-diagnostics", {
    path,
    contentType: "application/json",
  });
  // The E2E web server intentionally has no API. Retain those network errors in
  // the attachment, but still reject JS/CSP failures and every unrelated error.
  const unexpected = errors.filter(
    (error) =>
      !(
        error.message ===
          "Failed to load resource: net::ERR_CONNECTION_REFUSED" &&
        error.url.startsWith("http://localhost:3001/")
      ),
  );
  expect(unexpected).toEqual([]);
}

for (const viewport of [
  { name: "desktop", width: 1440, height: 1000 },
  { name: "phone", width: 390, height: 844 },
]) {
  test(`container views keep real notes and contents accessible on ${viewport.name}`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000); // Restore + multiple real-document navigation/reload steps.
    const errors = await observeBrowserErrors(page);
    await page.setViewportSize(viewport);
    await page.goto("/app/backup-restore");
    await restoreBackupArtifact(page, {
      artifactPath,
      password: "container-view-test-only",
    });
    await clearStaleLocalState(page);
    await page.goto(`/app/explorer/containers/${folderId}`);
    await assertNoPrimaryManagement(page);
    await expect(
      page
        .getByRole("button", { name: "Supporting files", exact: true })
        .last(),
    ).toBeVisible();
    await openPrimaryDocumentSettings(page);
    const primary = page.getByRole("combobox", {
      name: "Primary document",
      exact: true,
    });
    await expect(primary).toContainText("None");
    await expect(
      page.getByText(
        "New offline documents become available here after their first sync.",
      ),
    ).toBeVisible();
    await primary.click();
    await expect(
      page.getByRole("option", { name: "Ada Lovelace", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("option", { name: "Offline draft", exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await choosePrimaryDocument(page, "Ada Lovelace");
    await assertContactAndNotes(page);
    await assertContactEditingSurvivesRefresh(page);
    await assertContentsAreRouted(page);
    await assertAddressOpensInFolder(page);
    await page.reload();
    await expect(
      page
        .locator(".container-document-view")
        .getByText("Ada Lovelace", { exact: true }),
    ).toBeVisible();
    await assertNoPrimaryManagement(page);
    await openPrimaryDocumentSettings(page, "primary-view");
    await expect(
      page.getByRole("combobox", { name: "Primary document", exact: true }),
    ).toContainText("Ada Lovelace");
    await choosePrimaryDocument(page, "Grace Hopper");
    await expect(
      page
        .locator(".container-document-view")
        .getByText("Grace Hopper", { exact: true }),
    ).toBeVisible();
    await openPrimaryDocumentSettings(page, "primary-view");
    await expect(
      page.getByRole("combobox", { name: "Primary document", exact: true }),
    ).toContainText("Grace Hopper");
    await choosePrimaryDocument(page, "None");
    await expect(
      page
        .getByRole("button", { name: "Supporting files", exact: true })
        .last(),
    ).toBeVisible();
    await assertDefaultNotesView(page);
    await assertBrowserDiagnostics(errors, testInfo);
  });
}
