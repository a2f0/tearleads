import { expect, type Locator, type Page } from "@playwright/test";

/** A page, or one window in it. */
type Scope = Locator | Page;

/** Chooses a type in Explorer's New Document, which a cold start can delay. */
export async function startNewDocument(
  scope: Scope,
  type: string | RegExp,
): Promise<void> {
  await scope
    .getByRole("button", { name: "New Document" })
    .first()
    .click({ timeout: 60_000 });
  await scope
    .getByRole("button", { name: type, exact: typeof type === "string" })
    .first()
    .click();
}

/** The same in Explorer on a phone, which the test has yet to open. */
export async function startNewDocumentOnPhone(
  page: Page,
  type: RegExp,
): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/explorer");
  await startNewDocument(page, type);
}

export function noteEditor(scope: Scope): Locator {
  return scope.getByRole("textbox", { name: "Notes editor" });
}

/** Creates a note in the folder that Explorer shows, and returns its editor. */
export async function createNote(scope: Scope): Promise<Locator> {
  await startNewDocument(scope, "Note");
  const editor = noteEditor(scope);
  await expect(editor).toBeEditable({ timeout: 30_000 });
  return editor;
}

/** Opens Notes on a phone and creates the first note there. */
export async function createNoteInPhoneNotes(page: Page): Promise<Locator> {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/notes");
  await page
    .getByRole("button", { name: "No notes. Create one", exact: true })
    .click({ timeout: 30_000 });
  const editor = noteEditor(page);
  await expect(editor).toBeEditable({ timeout: 30_000 });
  return editor;
}

/** Opens the dialog that creates a folder in the one Explorer shows. */
export async function openCreateFolder(page: Page): Promise<Locator> {
  const create = page.getByRole("button", {
    name: "Create Child Folder",
    exact: true,
  });
  await expect(create).toBeEnabled({ timeout: 30_000 });
  await create.click();
  const dialog = page.getByRole("dialog", { name: "Create Child Folder" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Creates a folder at the root. Explorer opens it. */
export async function createRootFolder(
  page: Page,
  name: string,
): Promise<void> {
  await page.goto("/app/explorer");
  const dialog = await openCreateFolder(page);
  await dialog.getByRole("textbox", { name: "Container name" }).fill(name);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(
    page.getByRole("button", { name: `Folder actions: ${name}` }),
  ).toBeVisible({ timeout: 30_000 });
}
