import { expect, type Page } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";

/** A file to attach, as `setInputFiles` takes it. */
export interface AttachedFile {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly name: string;
}

/**
 * Creates the first identity and a new note, then attaches `file` and waits
 * for its tile. Uses the phone layout, where an empty notes list offers to
 * create a note.
 */
export async function attachToNewNote(
  page: Page,
  file: AttachedFile,
): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/notes");
  await createFirstIdentity(page);
  // The empty-list action appears once the notes directory finishes loading.
  await page.getByRole("button", { name: "No notes. Create one" }).click();
  await expect(
    page.getByRole("textbox", { name: "Notes editor" }),
  ).toBeEditable();
  await page.locator(".note-document-file-input").setInputFiles(file);
  await expect(
    page.getByRole("button", { name: `Open ${file.name}` }),
  ).toBeVisible();
}
