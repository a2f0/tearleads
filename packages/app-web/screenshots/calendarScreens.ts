import { expect, type Locator, type Page } from "@playwright/test";
import { seedExpectations, sharedCalendar } from "./continuity";

type Scope = Page | Locator;

// Events guaranteed to render as visible chips on the current month grid across
// every day of the year without overflowing into `+N more` on today's cell
// (weekly recurring, multi-day all-day, yearly recurring all-day, and
// weekdays recurring).
const REQUIRED_VISIBLE_EVENTS = [
  "Sunday dinner at Mom & Dad's",
  "Climbing at Port Alder Gym",
  "Lake Kestrel cabin weekend",
  "Annual emergency kit & insurance review",
  "Daily design sync",
] as const;

const REQUIRED_FAMILY_EVENTS = [
  "Sunday dinner at Mom & Dad's",
  "Climbing at Port Alder Gym",
  "Family check-in call",
  "Lake Kestrel cabin weekend",
  "Annual emergency kit & insurance review",
  "Saturday farmers market with Pepper",
  "Dr. Osei follow-up appointment",
  "Wooden skiff sea trial",
] as const;

const workCalendar = seedExpectations.folders
  .flatMap(({ calendars }) => calendars ?? [])
  .find(({ name }) => name === "Work");

for (const title of REQUIRED_FAMILY_EVENTS) {
  if (!sharedCalendar.eventTitles.includes(title)) {
    throw new Error(
      `Continuity calendar "${sharedCalendar.name}" is missing expected event "${title}".`,
    );
  }
}

if (
  !workCalendar?.eventTitles.includes("Daily design sync") ||
  (sharedCalendar.authors?.length ?? 0) < 2
) {
  throw new Error(
    "Continuity does not provide the expected Work calendar and collaborative Family calendar additions.",
  );
}

const WORK_CALENDAR_NAME = workCalendar.name;

/**
 * Waits until the Calendar mini-app finishes syncing/indexing and renders the
 * populated Family and Work calendars on the current month grid.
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
    .toBeGreaterThanOrEqual(20);
  const sidebar = scope.locator(".calendar-sidebar");
  if (await sidebar.isVisible()) {
    await expect(
      sidebar.getByText(sharedCalendar.name, { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      sidebar.getByText(WORK_CALENDAR_NAME, { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
  }
}
