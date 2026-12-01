import { expect, type Locator, type Page } from "@playwright/test";
import { seedExpectations } from "./continuity";

type Scope = Page | Locator;

const familyCalendar = seedExpectations.folders
  .flatMap(({ calendars }) => calendars ?? [])
  .find(({ eventTitles }) => eventTitles.length >= 5);

if (!familyCalendar) {
  throw new Error("Continuity has no seeded Family calendar.");
}
const FAMILY_CALENDAR_NAME = familyCalendar.name;

// Events guaranteed to land in every current month (weekly recurring,
// today-relative, and monthDay-anchored).
const REQUIRED_VISIBLE_EVENTS = familyCalendar.eventTitles.filter((title) =>
  [
    "Sunday dinner at Mom & Dad's",
    "Family check-in call",
    "Lake Kestrel cabin weekend",
  ].includes(title),
);

/**
 * Waits until the Calendar mini-app finishes syncing/indexing and renders the
 * populated Family calendar on the current month grid.
 */
export async function assertCalendarCaptureReady(scope: Scope): Promise<void> {
  await expect(scope.locator(".calendar-month-grid")).toBeVisible({
    timeout: 30_000,
  });
  await expect(scope.getByText(/Indexing calendar dates/u)).toHaveCount(0, {
    timeout: 60_000,
  });
  await expect(scope.getByText(/still downloading/u)).toHaveCount(0, {
    timeout: 60_000,
  });
  for (const title of REQUIRED_VISIBLE_EVENTS) {
    await expect(
      scope.locator(".calendar-event-chip", { hasText: title }).first(),
    ).toBeVisible({ timeout: 60_000 });
  }
  await expect
    .poll(() => scope.locator(".calendar-event-chip").count(), {
      timeout: 60_000,
    })
    .toBeGreaterThanOrEqual(10);
  const sidebar = scope.locator(".calendar-sidebar");
  if (await sidebar.isVisible()) {
    await expect(
      sidebar.getByText(FAMILY_CALENDAR_NAME, { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
  }
}
