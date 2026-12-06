import { expect, test } from "bun:test";
import { isDiagnosticAction, isDiagnosticArea } from "./activity";
import { sanitizeBreadcrumb } from "./browserPrivacy";

test("activity allowlist accepts system-monitor seed breadcrumbs and rejects free-form values", () => {
  expect(isDiagnosticArea("system-monitor")).toBe(true);
  expect(isDiagnosticAction("seed")).toBe(true);
  expect(isDiagnosticAction("seed:household-refrigerator.jpg")).toBe(false);

  expect(
    sanitizeBreadcrumb({
      category: "app.activity",
      data: { area: "system-monitor", action: "seed" },
      timestamp: 123,
    }),
  ).toEqual({
    category: "app.activity",
    level: "info",
    data: { area: "system-monitor", action: "seed" },
    timestamp: 123,
  });

  expect(
    sanitizeBreadcrumb({
      category: "app.activity",
      data: {
        area: "system-monitor",
        action: "seed household-refrigerator.jpg",
      },
    }),
  ).toBeNull();
});
