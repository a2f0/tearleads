import { expect, type Locator, type Page } from "@playwright/test";
import { sharedCalendar } from "./continuity";

type Scope = Page | Locator;

// Events guaranteed to land in the browser's current month when `seed.setup.ts`
// seeds the throwaway capture API in the same `America/Los_Angeles` time zone
// immediately before capture (weekly recurring, today-relative, and monthDay).
const REQUIRED_VISIBLE_EVENTS = [
  "Sunday dinner at Mom & Dad's",
  "Family check-in call",
  "Lake Kestrel cabin weekend",
] as const;

for (const title of REQUIRED_VISIBLE_EVENTS) {
  if (!sharedCalendar.eventTitles.includes(title)) {
    throw new Error(
      `Continuity calendar "${sharedCalendar.name}" is missing expected event "${title}".`,
    );
  }
}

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
      sidebar.getByText(sharedCalendar.name, { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
  }
}
