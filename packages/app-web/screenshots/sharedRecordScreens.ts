import { expect, type Locator, type Page } from "@playwright/test";
import {
  type FileAdditionExpectation,
  type SharedRecordExpectation,
  sharedRecords,
} from "./continuity";
import { openExplorerDocument } from "./documentImages";
import { openItemInfo } from "./getInfoScreens";
import { openExplorerFolder } from "./householdScreens";

/*
 * The seeded Family folder's records, which the account's owner started and
 * family members then added to through the Family group's write grant. Each
 * shows attribution for a structure other than a note's prose: an insurance
 * policy's fields by who set each one (Get Info > Attribution), a blood
 * pressure reading's cells (its Attribution details), and a to-do list's
 * completions, with the list's History naming each member's lane.
 */

type Scope = Page | Locator;

const { policy: POLICY, tracker: TRACKER, todoList: TODO_LIST } = sharedRecords;

/** The owner shows as the signed-in user; members by their profile names. */
const OWNER = "You";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** A label that is exactly `text`, not one that merely contains it. */
function exactly(text: string): RegExp {
  return new RegExp(`^${escapeRegExp(text)}$`, "u");
}

function writersOf(record: SharedRecordExpectation): string[] {
  return [OWNER, ...new Set(record.additions.map(({ author }) => author))];
}

/** The page a scope belongs to: overlays and menus portal outside a window. */
function pageOf(scope: Scope): Page {
  return "page" in scope ? scope.page() : scope;
}

async function openSharedRecord(
  scope: Scope,
  record: SharedRecordExpectation,
): Promise<void> {
  await openExplorerFolder(scope, record.folder, record.title);
  await openExplorerDocument(scope, record.title);
}

/** firstName -> "First Name", as Get Info labels a structured field. */
function fieldLabel(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** The value beside a Get Info row's label. */
function infoValue(panel: Locator, label: string): Locator {
  return panel
    .locator("dt")
    .filter({ hasText: exactly(label) })
    .locator("xpath=following-sibling::dd[1]");
}

/** Who last set each of the policy's fields: the owner, then each addition. */
function fieldWriters(record: SharedRecordExpectation): Map<string, string> {
  const writers = new Map(
    Object.keys(record.fields).map((key) => [key, OWNER]),
  );
  for (const { author, fields } of record.additions) {
    for (const key of Object.keys(fields ?? {})) writers.set(key, author);
  }
  return writers;
}

async function openRecordBlame(scope: Scope): Promise<void> {
  await openExplorerFolder(scope, POLICY.folder, POLICY.title);
  await openItemInfo(scope, POLICY.title, "Type");
  await scope.getByRole("tab", { name: "Attribution", exact: true }).click();
  const panel = scope.getByRole("tabpanel");
  for (const writer of writersOf(POLICY)) {
    await expect(infoValue(panel, writer)).toHaveText(/^\d+ ops?$/u, {
      timeout: 60_000,
    });
  }
  const writers = fieldWriters(POLICY);
  for (const [key, writer] of writers) {
    await expect(infoValue(panel, fieldLabel(key))).toHaveText(writer, {
      timeout: 60_000,
    });
  }
  // The fields follow the contributors; on a phone, scroll until they show.
  await panel.locator("dd").last().scrollIntoViewIfNeeded();
}

/** The first reading a member, not the owner, logged. */
function memberReading(record: SharedRecordExpectation) {
  const reading = record.additions.flatMap(({ rows }) => rows ?? [])[0];
  if (!reading) throw new Error(`No member added a row to ${record.title}.`);
  return reading;
}

function rowCount(record: SharedRecordExpectation): number {
  return (
    (record.rows?.length ?? 0) +
    record.additions.reduce((sum, { rows }) => sum + (rows?.length ?? 0), 0)
  );
}

async function openReadingAttribution(scope: Scope): Promise<void> {
  await openSharedRecord(scope, TRACKER);
  const table = scope.getByRole("table", { name: "Readings", exact: true });
  await expect(table.locator("tbody tr")).toHaveCount(rowCount(TRACKER), {
    timeout: 30_000,
  });
  const { measuredAt = "" } = memberReading(TRACKER);
  const row = table.locator("tbody tr").filter({
    hasText: measuredAt.slice(0, 19).replace("T", " "),
  });
  await expect(row).toHaveCount(1);
  // The readings sit below the charts, and a row menu closes on any scroll
  // outside it: center the row first, so neither click has to scroll.
  await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await row
    .getByRole("button", { name: /^Reading \d+ actions$/u })
    .click({ timeout: 20_000 });
  // The row menu and the details both render outside a window's own tree.
  const page = pageOf(scope);
  await page
    .locator(".menu")
    .last()
    .getByRole("button", { name: "Attribution", exact: true })
    .click({ timeout: 20_000 });
  const details = page.getByRole("dialog", { name: /^Reading \d+$/u });
  await expect(details).toBeVisible({ timeout: 20_000 });
  // Every cell names its verified writer, and none of them is the owner.
  const writers = details.locator(".document-row-detail-writer");
  await expect(writers).toHaveCount(5);
  await expect(writers).toHaveText(Array(5).fill(/^set by (?!you$).+$/u), {
    timeout: 60_000,
  });
  for (const label of ["Created", "Updated"]) {
    await expect(infoValue(details, label)).toHaveText(/ by (?!you$).+$/u, {
      timeout: 60_000,
    });
  }
  // The menu item was under the pointer; park it on the title.
  await details.getByRole("heading").first().hover();
}

/** The list's items with who wrote each: the owner's rows, then members'. */
function todoItems(record: SharedRecordExpectation) {
  const owned: FileAdditionExpectation = {
    author: OWNER,
    rows: record.rows ?? [],
  };
  return [owned, ...record.additions].flatMap(({ author, rows }) =>
    (rows ?? []).map(({ completedAt, text = "" }) => ({
      author,
      // An item is open while its completion time is empty.
      completed: (completedAt ?? "").trim().length > 0,
      text,
    })),
  );
}

async function expectTodoItems(scope: Scope): Promise<void> {
  const page = pageOf(scope);
  for (const { author, completed, text } of todoItems(TODO_LIST)) {
    // Match each item's own line (not its outer <li>, which encloses nested
    // subtasks) so subtask titles and completions never leak into parents.
    const item = scope.locator(".todo-item-line").filter({
      has: page.locator(".todo-item-title", { hasText: exactly(text) }),
    });
    await expect(item).toHaveCount(1, { timeout: 30_000 });
    const completion = item.locator(".todo-item-completion");
    if (!completed) {
      await expect(completion).toHaveCount(0);
      continue;
    }
    // Whoever added a finished item also ticked it off, under their name.
    await expect(completion).toHaveText(
      new RegExp(`^Completed .+ by ${escapeRegExp(author)}$`, "u"),
      { timeout: 60_000 },
    );
  }
}

async function openSharedTodoList(scope: Scope): Promise<void> {
  await openSharedRecord(scope, TODO_LIST);
  await expectTodoItems(scope);
  await expect
    .poll(() => scope.locator("li.todo-item--subtask").count(), {
      timeout: 20_000,
    })
    .toBeGreaterThanOrEqual(2);
  await expect
    .poll(() => scope.locator(".todo-chip").count(), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(4);
}

/** The list's History at its latest change, with a lane for each writer. */
async function openTodoListHistory(scope: Scope): Promise<void> {
  await openSharedTodoList(scope);
  await scope.getByRole("button", { name: "History", exact: true }).click();
  const timeline = scope.getByRole("region", { name: "History", exact: true });
  await expect(timeline).toBeVisible({ timeout: 30_000 });
  await expect(
    timeline.locator(".explorer-document-history-position"),
  ).toHaveText(/^(\d+) \/ \1$/u, { timeout: 30_000 });
  await expect(
    scope.locator(".explorer-document-history-view[aria-busy='false']"),
  ).toHaveCount(1, { timeout: 30_000 });
  await expectHistoryLanes(timeline, writersOf(TODO_LIST));
  const lastAuthor = TODO_LIST.additions.at(-1)?.author ?? "";
  const caption = timeline.locator(".explorer-document-history-caption");
  await expect(caption).toContainText(`Uploaded by ${lastAuthor}`, {
    timeout: 30_000,
  });
  // The pointer rests on the History button; park it on the caption.
  await caption.hover();
}

/**
 * History's activity track has one named lane for each writer, so a capture
 * of it shows who changed the document and when, not one anonymous track.
 */
export async function expectHistoryLanes(
  timeline: Locator,
  writers: readonly string[],
): Promise<void> {
  const lanes = timeline.locator(".explorer-document-history-heatmap-label");
  for (const writer of writers) {
    await expect(lanes.filter({ hasText: exactly(writer) })).toHaveCount(1, {
      timeout: 60_000,
    });
  }
  await expect(lanes).toHaveCount(writers.length);
}

export const SHARED_RECORD_SCREENS = [
  { name: "record-blame", open: openRecordBlame },
  { name: "tracker-attribution", open: openReadingAttribution },
  { name: "todo-list-detail", open: openSharedTodoList },
  { name: "todo-list-history", open: openTodoListHistory },
].map((screen) => ({
  ...screen,
  route: "/app/explorer",
  menuLabel: "Explorer",
}));
