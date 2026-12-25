import { expect, test } from "bun:test";
import { laterIsoDate } from "./calendarRange";

test("laterIsoDate returns the later date in either order", () => {
  expect(laterIsoDate("2026-12-01", "2026-12-24")).toBe("2026-12-24");
  expect(laterIsoDate("2026-12-24", "2026-12-01")).toBe("2026-12-24");
  expect(laterIsoDate("2026-12-24", "2026-12-24")).toBe("2026-12-24");
});
