import { expect, test } from "bun:test";
import {
  formatRootRouteSegments,
  JOBS_ROOT_ROUTE,
  parseRootRouteSegments,
  type RootRoute,
  rootRouteForView,
} from "./routes";
import { rootDetailParentRoute } from "./useRootNavigation";

test("root routes round-trip through path segments", () => {
  expect(parseRootRouteSegments([])).toEqual({ view: "menu" });
  expect(parseRootRouteSegments(["identities"])).toEqual({
    userId: null,
    view: "identities",
  });
  expect(parseRootRouteSegments(["identities", "user-1"])).toEqual({
    userId: "user-1",
    view: "identities",
  });
  expect(parseRootRouteSegments(["unknown"])).toEqual({ view: "menu" });

  expect(formatRootRouteSegments({ view: "menu" })).toEqual([]);
  expect(formatRootRouteSegments({ userId: null, view: "identities" })).toEqual(
    ["identities"],
  );
  expect(
    formatRootRouteSegments({ userId: "user-1", view: "identities" }),
  ).toEqual(["identities", "user-1"]);
  expect(rootRouteForView("identities")).toEqual({
    userId: null,
    view: "identities",
  });
  expect(rootRouteForView("menu")).toEqual({ view: "menu" });
});

test("organization routes and identity return paths survive URL round trips", () => {
  for (const segments of [
    ["organizations"],
    ["organizations", "org-1"],
    ["reports"],
    ["reports", "ops-health"],
    ["organizations", "org-1", "data-usage", "reports"],
    ["organizations", "org-1", "data-usage"],
    ["organizations", "org-1", "identities"],
    ["identities", "user-1", "organizations", "org-1"],
    ["identities", "user-1", "organizations", "org-1", "reports"],
    ["identities", "user-1", "organizations", "org-1", "billing"],
    ["identities", "user-1", "organizations", "org-1", "billing", "reports"],
  ]) {
    expect(formatRootRouteSegments(parseRootRouteSegments(segments))).toEqual(
      segments,
    );
  }
  expect(rootRouteForView("organizations")).toEqual({
    organizationId: null,
    view: "organizations",
  });
});

test("identity routes return to Reports directly or through an organization", () => {
  expect(
    parseRootRouteSegments([
      "identities",
      "user-1",
      "organizations",
      "org-1",
      "reports",
    ]),
  ).toEqual({
    view: "identities",
    userId: "user-1",
    returnOrganizationId: "org-1",
    returnTo: { reportId: null, view: "reports" },
  });
  // The RevenueCat report links a delivery's buyer straight to identity detail.
  expect(parseRootRouteSegments(["identities", "user-1", "reports"])).toEqual({
    view: "identities",
    userId: "user-1",
    returnTo: { reportId: null, view: "reports" },
  });
  expect(
    formatRootRouteSegments({
      returnTo: { reportId: null, view: "reports" },
      userId: "user-1",
      view: "identities",
    }),
  ).toEqual(["identities", "user-1", "reports"]);
});

test("audit routes keep their subject through URL round trips", () => {
  expect(parseRootRouteSegments(["audit"])).toEqual({
    subjectId: null,
    view: "audit",
  });
  expect(parseRootRouteSegments(["audit", "user-1"])).toEqual({
    subjectId: "user-1",
    view: "audit",
  });
  expect(formatRootRouteSegments({ subjectId: null, view: "audit" })).toEqual([
    "audit",
  ]);
  expect(
    formatRootRouteSegments({ subjectId: "user-1", view: "audit" }),
  ).toEqual(["audit", "user-1"]);
  expect(rootRouteForView("audit")).toEqual({ subjectId: null, view: "audit" });
});

test("details opened from the audit trail return to it with its subject", () => {
  for (const segments of [
    ["identities", "user-1", "audit"],
    ["identities", "user-1", "audit", "user-2"],
    ["identities", "user-1", "organizations", "org-1", "audit", "user-2"],
    ["organizations", "org-1", "overview", "audit"],
    ["organizations", "org-1", "identities", "audit", "user-2"],
  ]) {
    expect(formatRootRouteSegments(parseRootRouteSegments(segments))).toEqual(
      segments,
    );
  }
  expect(
    parseRootRouteSegments([
      "organizations",
      "org-1",
      "overview",
      "audit",
      "user-2",
    ]),
  ).toEqual({
    organizationId: "org-1",
    returnTo: { subjectId: "user-2", view: "audit" },
    tab: "overview",
    view: "organizations",
  });
});

test("reports open one at a time and details return to the report they came from", () => {
  expect(parseRootRouteSegments(["reports"])).toEqual({
    reportId: null,
    view: "reports",
  });
  expect(parseRootRouteSegments(["reports", "revenuecat"])).toEqual({
    reportId: "revenuecat",
    view: "reports",
  });
  // An unknown report falls back to the listing rather than an empty page.
  expect(parseRootRouteSegments(["reports", "nope"])).toEqual({
    reportId: null,
    view: "reports",
  });
  expect(rootRouteForView("reports")).toEqual({
    reportId: null,
    view: "reports",
  });
  for (const segments of [
    ["identities", "user-1", "reports", "revenuecat"],
    ["organizations", "org-1", "billing", "reports", "ops-health"],
    [
      "identities",
      "user-1",
      "organizations",
      "org-1",
      "billing",
      "reports",
      "ops-health",
    ],
  ]) {
    expect(formatRootRouteSegments(parseRootRouteSegments(segments))).toEqual(
      segments,
    );
  }
  expect(
    parseRootRouteSegments([
      "organizations",
      "org-1",
      "data-usage",
      "reports",
      "data-usage",
    ]),
  ).toEqual({
    organizationId: "org-1",
    returnTo: { reportId: "data-usage", view: "reports" },
    tab: "data-usage",
    view: "organizations",
  });
});

test("job routes open a job and one of its runs, and step back one level at a time", () => {
  const run: RootRoute = {
    jobId: "storage-maintenance",
    runId: "run-1",
    view: "jobs",
  };
  const job: RootRoute = {
    jobId: "storage-maintenance",
    runId: null,
    view: "jobs",
  };
  expect(parseRootRouteSegments(["jobs"])).toEqual(JOBS_ROOT_ROUTE);
  expect(parseRootRouteSegments(["jobs", "storage-maintenance"])).toEqual(job);
  expect(
    parseRootRouteSegments(["jobs", "storage-maintenance", "runs", "run-1"]),
  ).toEqual(run);
  // A malformed run path falls back to the job it names.
  expect(
    parseRootRouteSegments(["jobs", "storage-maintenance", "logs", "run-1"]),
  ).toEqual(job);
  for (const route of [JOBS_ROOT_ROUTE, job, run]) {
    expect(parseRootRouteSegments(formatRootRouteSegments(route))).toEqual(
      route,
    );
  }
  expect(rootRouteForView("jobs")).toEqual(JOBS_ROOT_ROUTE);
  expect(rootDetailParentRoute(run)).toEqual(job);
  expect(rootDetailParentRoute(job)).toEqual(JOBS_ROOT_ROUTE);
  expect(rootDetailParentRoute(JOBS_ROOT_ROUTE)).toBeNull();
});
