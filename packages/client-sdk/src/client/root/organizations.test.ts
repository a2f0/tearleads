import { expect, test } from "bun:test";
import { createRoot, type Root, type RootRuntime } from "./index";

function createRuntime() {
  let isRoot = true;
  let resolve: (() => void) | undefined;
  const deferred = new Promise<void>((done) => {
    resolve = done;
  });
  let calls = 0;
  const listeners = new Set<() => void>();
  const failAfterRelease = async () => {
    calls += 1;
    await deferred;
    return {
      ok: false as const,
      message: "Original request failure",
      status: 500,
      kind: "http" as const,
      method: "GET" as const,
      path: "/root/organizations",
      report: () => undefined,
      statusText: "Server Error",
    };
  };
  const runtime: RootRuntime = {
    authToken: () => "root-token",
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    workflowInput: () => ({
      auth: {
        isAuthenticated: true,
        isRoot,
        userId: "root-user",
        organizationId: "root-org",
      },
      crypto: { signingFingerprint: "f".repeat(64) },
      apiClient: {
        getRootOrganizationDataUsageResult: failAfterRelease,
        listRootDataUsageReportResult: failAfterRelease,
        listRootPendingBlobDeletionsResult: failAfterRelease,
        getRootIdentityResult: failAfterRelease,
        listRootIdentitiesResult: failAfterRelease,
        listRootIdentityOrganizationsResult: failAfterRelease,
        getRootOrganizationResult: failAfterRelease,
        listRootOrganizationsResult: failAfterRelease,
        listRootOrganizationIdentitiesResult: failAfterRelease,
        listRootAuditEventsResult: failAfterRelease,
        getRootOpsHealthReportResult: failAfterRelease,
        listRootJobsResult: failAfterRelease,
        listRootJobRunsResult: failAfterRelease,
        getRootJobRunResult: failAfterRelease,
        listRootOrganizationRevenuecatEventsResult: failAfterRelease,
        listRootRevenuecatEventsReportResult: failAfterRelease,
        liftRootIdentitySuspensionResult: failAfterRelease,
        suspendRootIdentityResult: failAfterRelease,
      },
    }),
  };
  return {
    root: createRoot(runtime),
    calls: () => calls,
    release: () => resolve?.(),
    demote: () => {
      isRoot = false;
      for (const listener of listeners) listener();
    },
  };
}

test("every organization, report, audit and suspension call is locally gated and drops replies after demotion", async () => {
  const lookups: Record<string, (root: Root) => Promise<unknown>> = {
    list: (root) => root.listOrganizations(),
    detail: (root) => root.loadOrganization("org"),
    identities: (root) => root.listOrganizationIdentities("org"),
    usage: (root) => root.loadOrganizationDataUsage("org"),
    report: (root) => root.listDataUsageReport(),
    pendingDeletions: (root) => root.listPendingBlobDeletions(),
    opsHealth: (root) => root.loadOpsHealthReport(),
    jobs: (root) => root.listJobs(),
    jobRuns: (root) => root.listJobRuns("billing-maintenance"),
    jobRun: (root) => root.loadJobRun("billing-maintenance", "run"),
    revenuecat: (root) => root.listOrganizationRevenuecatEvents("org"),
    revenuecatReport: (root) => root.listRevenuecatEventsReport(),
    audit: (root) => root.listAuditEvents(),
    suspend: (root) => root.suspendIdentity("user"),
    lift: (root) => root.liftIdentitySuspension("user"),
  };
  for (const lookup of Object.values(lookups)) {
    const runtime = createRuntime();
    const request = () => lookup(runtime.root);
    const pending = request();
    expect(runtime.calls()).toBe(1);
    runtime.demote();
    runtime.release();
    expect(await pending).toMatchObject({
      ok: false,
      status: null,
      message: "The session changed while the request was in flight.",
    });
    expect(await request()).toMatchObject({
      ok: false,
      status: null,
      message: "The current session is not a platform operator.",
    });
    expect(runtime.calls()).toBe(1);
  }
});
