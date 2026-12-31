import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { SIGNED_IN_APP_URL } from "../signedInServer";

/*
 * A group's members are listed in the org manager's table: the column menu in
 * the kebab column's heading, edges a reader can drag between the data
 * columns, and on a phone each member folded onto two lines. Signed in,
 * because registration puts the account's owner in its Admins group.
 */
test.use({ baseURL: SIGNED_IN_APP_URL });

/** Lets a pane's entrance finish, so boxes are final. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().endTime !== Infinity,
        )
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
}

/** The owner's row: registration leaves them the group's only member. */
function memberRow(members: Locator): Locator {
  return members.locator("tbody tr.org-manager-member-row").first();
}

async function openAdminsMembers(page: Page): Promise<Locator> {
  await page.goto("/app/org-manager/groups");
  // A phone folds the group's name into a labelled summary, so the row is
  // found by its accessible name rather than by an exact cell text.
  await page
    .getByRole("table", { name: "Groups" })
    .getByRole("row", { name: /\bAdmins\b/u })
    .click({ timeout: 60_000 });
  const members = page.getByRole("table", { name: "Members" });
  await expect(memberRow(members)).toBeVisible({ timeout: 60_000 });
  await settle(page);
  return members;
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("Expected a drawn element.");
  }
  return box;
}

test("group members draw a table whose columns can be resized", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const members = await openAdminsMembers(page);

  await expect(members.getByRole("button", { name: "Columns" })).toBeVisible();
  await expect(
    memberRow(members).getByRole("button", { name: /^Actions for /u }),
  ).toBeVisible();
  const role = members.getByRole("columnheader", { name: "Role" });
  const before = await boxOf(role);
  const grip = await boxOf(
    members.getByRole("separator", { name: "Resize User and Role columns" }),
  );
  const y = grip.y + grip.height / 2;
  await page.mouse.move(grip.x + grip.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 - 60, y, { steps: 6 });
  await page.mouse.up();

  // Dragging the edge 60px toward the user column hands Role those 60px.
  expect((await boxOf(role)).width - before.width).toBeCloseTo(60, 0);
});

test("group members fold onto two lines on a phone", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const members = await openAdminsMembers(page);
  const row = memberRow(members);

  await expect(row.locator(".mini-app-compact-table-line")).toHaveCount(2);
  expect((await boxOf(row)).height).toBe(56);
  // A folded table has no column edges to drag, but keeps its gear and kebab.
  await expect(members.getByRole("separator")).toHaveCount(0);
  await expect(members.getByRole("button", { name: "Columns" })).toBeVisible();
  await expect(
    row.getByRole("button", { name: /^Actions for /u }),
  ).toBeVisible();
});
