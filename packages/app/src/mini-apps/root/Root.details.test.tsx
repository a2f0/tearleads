import { expect, test } from "bun:test";
import type { RootJob, RootJobRun } from "@tearleads/client-sdk";
import { fireEvent } from "@testing-library/react";
import type { ReactElement } from "react";
import {
  renderRootView,
  rootFailure,
} from "../../../test/helpers/root/renderRootView";
import { ROOT_TEST_ORGANIZATION } from "../../../test/helpers/root/rootConsoleFixtures";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import { JobDetailView } from "./jobs/JobDetailView";
import { JobRunView } from "./jobs/JobRunView";
import { JobsView } from "./jobs/JobsView";
import { OrganizationDataUsage } from "./organizations/OrganizationDataUsage";
import { OrganizationDetailView } from "./organizations/OrganizationDetailView";
import { OrganizationIdentities } from "./organizations/OrganizationIdentities";
import { OrganizationRevenuecatEvents } from "./revenuecat/OrganizationRevenuecatEvents";
import { useRootRefresh } from "./tables/useRootRefresh";

const restores = undoAfterEach();
const ignore = () => undefined;
const { organizationId } = ROOT_TEST_ORGANIZATION.organization;

const job: RootJob = {
  description: "Reclaims storage.",
  health: "healthy",
  id: "storage",
  lastFailedAt: null,
  lastRun: null,
  lastSucceededAt: null,
  name: "Storage maintenance",
  schedule: {
    cron: "0 * * * *",
    description: "Every hour",
    nextRunAt: null,
    previousRunAt: null,
    timezone: "UTC",
  },
  steps: [],
};

const usage = (byteLength: number) => ({
  blobs: { blobCount: 0, byteLength: 0 },
  documents: { breakdown: [], byteLength, documentCount: 1, updateCount: 1 },
  organizationId,
  totalByteLength: byteLength,
});

test("a tab's own Refresh takes the place of the organization's", async () => {
  let detailReloads = 0;
  const tabs: ReadonlyArray<
    [
      ReactElement,
      (
        | "listOrganizationIdentities"
        | "listOrganizationRevenuecatEvents"
        | "loadOrganizationDataUsage"
      ),
      object,
    ]
  > = [
    [
      <OrganizationIdentities
        key="1"
        onSelectIdentity={ignore}
        organizationId={organizationId}
      />,
      "listOrganizationIdentities",
      { identities: [], nextCursor: null },
    ],
    [
      <OrganizationRevenuecatEvents
        key="2"
        detailLoading={false}
        onRefreshDetail={() => {
          detailReloads += 1;
        }}
        onSelectIdentity={ignore}
        organizationId={organizationId}
      />,
      "listOrganizationRevenuecatEvents",
      { events: [], nextCursor: null },
    ],
    [
      <OrganizationDataUsage key="3" organizationId={organizationId} />,
      "loadOrganizationDataUsage",
      usage(1),
    ],
  ];
  for (const [tab, method, data] of tabs) {
    let outerRefreshes = 0;
    function Organization({ children }: { children: ReactElement }) {
      useRootRefresh({
        loading: false,
        refresh: () => {
          outerRefreshes += 1;
        },
      });
      return children;
    }
    const { refresh, sent, sentAt, view } = renderRootView(
      restores,
      <Organization>{tab}</Organization>,
      [method],
    );
    await sentAt(0).answer({ data, ok: true });
    await refresh();
    expect({ outerRefreshes, requests: sent.length }).toEqual({
      outerRefreshes: 0,
      requests: 2,
    });
    view.unmount();
  }
  // The deliveries sit beside the organization's billing, and reload it too.
  expect(detailReloads).toBe(1);
});

test("the deliveries' Refresh stays busy while the organization reloads", async () => {
  const { refreshState, sentAt } = renderRootView(
    restores,
    <OrganizationRevenuecatEvents
      detailLoading
      onRefreshDetail={ignore}
      onSelectIdentity={ignore}
      organizationId={organizationId}
    />,
    ["listOrganizationRevenuecatEvents"],
  );
  await sentAt(0).answer({ data: { events: [], nextCursor: null }, ok: true });
  expect(refreshState()).toEqual({ disabled: true, refreshing: true });
});

test("usage from before a refresh is not shown while it is measured again", async () => {
  const { refresh, sentAt, view } = renderRootView(
    restores,
    <OrganizationDataUsage organizationId={organizationId} />,
    ["loadOrganizationDataUsage"],
  );
  await sentAt(0).answer({ data: usage(4321), ok: true });
  const measured = view.container.textContent;
  await refresh();
  expect(view.container.textContent).not.toBe(measured);
  await sentAt(1).answer({ data: usage(4321), ok: true });
  expect(view.container.textContent).toBe(measured);
});

test("an organization that can't be read says so, beside what was read before", async () => {
  const { refresh, sentAt, view } = renderRootView(
    restores,
    <OrganizationDetailView
      activeTab="overview"
      onSelectIdentity={ignore}
      onTabChange={ignore}
      organizationId={organizationId}
    />,
    ["loadOrganization"],
  );
  expect(view.getByText("Loading organization...")).toBeTruthy();
  await sentAt(0).answer({ data: ROOT_TEST_ORGANIZATION, ok: true });
  await refresh();
  await sentAt(1).answer(rootFailure);
  expect(view.getByText(rootFailure.message)).toBeTruthy();
  expect(view.getByRole("heading", { name: organizationId })).toBeTruthy();
});

test("a job's Refresh reads the job and its runs, and is busy for both", async () => {
  const { refresh, refreshState, sentAt, view } = renderRootView(
    restores,
    <JobDetailView jobId={job.id} onSelectRun={ignore} />,
    ["listJobRuns", "listJobs"],
  );
  const busy = { disabled: true, refreshing: true };
  const jobs = { data: { jobs: [job] }, ok: true as const };
  expect(view.getByText("Loading runs...")).toBeTruthy();
  const [listJobs, listRuns] = sentAt(0).args.length === 0 ? [0, 1] : [1, 0];
  await sentAt(listRuns).answer({
    data: { nextCursor: "next", runs: [] },
    ok: true,
  });
  expect(view.getByText("No runs recorded.")).toBeTruthy();
  expect(refreshState()).toEqual(busy);
  await sentAt(listJobs).answer(jobs);
  expect(refreshState()).toEqual({ disabled: false, refreshing: false });

  fireEvent.click(view.getByRole("button", { name: "Load more runs" }));
  expect(sentAt(2).args).toEqual([job.id, { cursor: "next" }]);
  await sentAt(2).answer({ data: { nextCursor: null, runs: [] }, ok: true });

  await refresh();
  expect([sentAt(3).args, sentAt(4).args]).toEqual([[], [job.id, {}]]);
  await sentAt(3).answer(jobs);
  expect(refreshState()).toEqual(busy);
});

test("a job without another run scheduled says None", async () => {
  const { sentAt, view } = renderRootView(
    restores,
    <JobsView onSelectJob={ignore} />,
    ["listJobs"],
  );
  await sentAt(0).answer({ data: { jobs: [job] }, ok: true });
  expect(view.getByText("None")).toBeTruthy();
  expect(view.getByText("Never")).toBeTruthy();
});

test("a run without steps says whether they are still to come", async () => {
  const run = (status: RootJobRun["status"]): RootJobRun => ({
    durationMs: null,
    error: null,
    failedSteps: [],
    finishedAt: null,
    id: "run",
    jobId: job.id,
    output: { lines: [], omittedLines: 0 },
    scheduledAt: "2026-12-04T11:00:00.000Z",
    startedAt: "2026-12-04T11:00:00.000Z",
    status,
    steps: [],
  });
  const { refresh, sentAt, view } = renderRootView(
    restores,
    <JobRunView jobId={job.id} runId="run" />,
    ["loadJobRun"],
  );
  await sentAt(0).answer({ data: run("running"), ok: true });
  expect(view.getByText("Steps are recorded when the run ends.")).toBeTruthy();
  await refresh();
  await sentAt(1).answer({ data: run("failed"), ok: true });
  expect(view.getByText("No steps ran.")).toBeTruthy();
});
