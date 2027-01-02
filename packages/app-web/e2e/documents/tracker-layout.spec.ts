import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { startNewDocumentOnPhone } from "../newDocument";
import { openExplorerFromDesktop } from "../windowedDesktop";
import {
  expectActionBelowField,
  expectWindowedInputClamps,
} from "./trackerAssertions";

// Each test first waits up to 30 s for a cold boot, so leave room for the
// steps that follow it.
test.describe.configure({ timeout: 60_000 });

function literalPattern(value: string): RegExp {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u");
}

interface Tracker {
  readonly type: ".env File" | "Blood Pressure" | "Weight";
  /** What a row is called where one is added: "Add Entry", "Save Entry". */
  readonly item: string;
  /** What the first row's own controls call it: "Entry 1 actions". */
  readonly firstRow: string;
  readonly lastField: string;
  readonly readRow: string;
  readonly editRow: string;
  readonly values: ReadonlyArray<readonly [label: string, value: string]>;
}

const BLOOD_PRESSURE: Tracker = {
  type: "Blood Pressure",
  item: "Reading",
  firstRow: "Reading 1",
  lastField: "Reading 1 notes",
  readRow: ".tracker-read-row",
  editRow: ".blood-pressure-reading-row",
  values: [
    ["Quick add systolic", "120"],
    ["Quick add diastolic", "80"],
  ],
};
const WEIGHT: Tracker = {
  type: "Weight",
  item: "Entry",
  firstRow: "Entry 1",
  lastField: "Entry 1 notes",
  readRow: ".tracker-read-row",
  editRow: ".weight-entry-row",
  values: [["Quick add weight", "180"]],
};
const ENV_FILE: Tracker = {
  type: ".env File",
  item: "Variable",
  firstRow: "Env variable 1",
  lastField: "Env variable 1 value",
  readRow: ".env-file-variable-read-row",
  editRow: ".env-file-variable-row",
  values: [
    ["Quick add env variable key", "API_URL"],
    ["Quick add env variable value", "https://example.test"],
  ],
};

async function openQuickAdd(
  scope: Locator | Page,
  { item }: Tracker,
): Promise<void> {
  const add = scope.getByRole("button", { name: `Add ${item}` });
  await add.click();
  await expect(add).toHaveCount(0);
}

/** Fills and saves the quick add form, then opens the new row to edit it. */
async function saveAndEditRow(
  page: Page,
  scope: Locator | Page,
  { firstRow, item, readRow, values }: Tracker,
): Promise<void> {
  for (const [label, value] of values) {
    await scope.getByLabel(label, { exact: true }).fill(value);
  }
  await scope.getByRole("button", { name: `Save ${item}` }).click();
  await expect(scope.locator(readRow)).toBeVisible();
  await scope.getByRole("button", { name: `${firstRow} actions` }).click();
  await page.getByRole("button", { name: "Edit" }).click();
}

/** The row's actions: below its last field, in one line of their own. */
async function expectActionsUnderRow(
  scope: Locator,
  { firstRow, lastField }: Tracker,
  actions: Locator,
): Promise<void> {
  const row = `${firstRow.charAt(0).toLowerCase()}${firstRow.slice(1)}`;
  await expectActionBelowField(scope, lastField, `Remove ${row}`);
  await expectActionsShareRow(actions, `Save ${row}`, `Remove ${row}`);
}

async function expectActionsShareRow(
  actions: Locator,
  saveLabel: string,
  removeLabel: string,
): Promise<void> {
  const save = actions.getByRole("button", { name: saveLabel });
  const remove = actions.getByRole("button", { name: removeLabel });
  await expect(save).toBeVisible();
  await expect(remove).toBeVisible();
  const saveBox = await save.boundingBox();
  const removeBox = await remove.boundingBox();
  if (!saveBox || !removeBox) {
    throw new Error("Expected visible tracker action geometry.");
  }
  expect(saveBox.y).toBeCloseTo(removeBox.y, 0);
  expect(saveBox.x + saveBox.width).toBeLessThanOrEqual(removeBox.x);
}

async function expectActionsFillRow(actions: Locator): Promise<void> {
  const actionBox = await actions.boundingBox();
  const buttons = actions.getByRole("button");
  const saveBox = await buttons.first().boundingBox();
  const removeBox = await buttons.last().boundingBox();
  if (!actionBox || !saveBox || !removeBox) {
    throw new Error("Expected visible tracker action geometry.");
  }
  expect(Math.abs(saveBox.x - actionBox.x)).toBeLessThanOrEqual(1);
  expect(
    Math.abs(removeBox.x + removeBox.width - (actionBox.x + actionBox.width)),
  ).toBeLessThanOrEqual(1);
  expect(Math.abs(saveBox.width - removeBox.width)).toBeLessThanOrEqual(1);
}

/** Adds a row in a window, edits it, and finishes with the toolbar's Save. */
async function checkWindowedTracker(
  explorerWindow: Locator,
  toolbar: Locator,
  tracker: Tracker,
  clamps: ReadonlyArray<readonly [label: string, capRem: number]>,
): Promise<void> {
  const save = toolbar.getByRole("button", { name: "Save" });
  await toolbar.getByRole("button", { name: "New Document" }).click();
  await explorerWindow
    .getByRole("button", { name: literalPattern(tracker.type) })
    .first()
    .click();
  await expect(save).toBeVisible();
  await openQuickAdd(explorerWindow, tracker);
  await expectWindowedInputClamps(explorerWindow, clamps);
  await saveAndEditRow(explorerWindow.page(), explorerWindow, tracker);

  const actions = explorerWindow
    .locator(tracker.editRow)
    .locator(".tracker-row-actions");
  await expectActionsUnderRow(explorerWindow, tracker, actions);
  await actions
    .getByRole("button", { name: `Save ${tracker.firstRow}` })
    .click();
  await expect(explorerWindow.locator(tracker.readRow)).toBeVisible();
  await expect(save).toBeVisible();
  await save.click();
  await expect(toolbar.getByRole("button", { name: "Edit" })).toBeVisible();
}

test("windowed health trackers share compact fields and finish actions", async ({
  page,
}) => {
  const { explorerWindow, toolbar } = await openExplorerFromDesktop(page);
  const back = toolbar.getByRole("button", { name: "Back" });
  await checkWindowedTracker(explorerWindow, toolbar, BLOOD_PRESSURE, [
    ["Quick add systolic", 7],
    ["Quick add diastolic", 7],
    ["Quick add pulse", 7],
    ["Quick add measured at", 14],
  ]);
  await back.click();
  await checkWindowedTracker(explorerWindow, toolbar, WEIGHT, [
    ["Quick add weight", 7],
    ["Quick add measured at", 14],
  ]);
  await back.click();
  await checkWindowedTracker(explorerWindow, toolbar, ENV_FILE, []);
});

for (const [title, tracker] of [
  ["mobile tracker actions span their rows", WEIGHT],
  // A variable needs only its key.
  [
    "mobile env variable actions span their row",
    { ...ENV_FILE, values: [["Quick add env variable key", "API_TOKEN"]] },
  ],
] as const) {
  test(title, async ({ page }) => {
    await startNewDocumentOnPhone(page, literalPattern(tracker.type));
    await openQuickAdd(page, tracker);
    await saveAndEditRow(page, page, tracker);

    const row = page.locator(tracker.editRow).first();
    const actions = row.locator(".tracker-row-actions");
    await expectActionsUnderRow(row, tracker, actions);
    await expectActionsFillRow(actions);
  });
}
