import type {
  EngineClient,
  RootRequestOutcome,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  EngineRemoteWorkflowError,
  runEngineRemoteRootAdmin,
  runEngineRemoteRootBillingAdmin,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineRemoteRootBillingAdminInput } from "@tearleads/core/engine-billing";
import type { EngineRemoteRootAdminInput } from "@tearleads/core/engine-wasm";
import {
  OrganizationDataUsageResponseSchema,
  PendingBlobDeletionsResponseSchema,
  RootAuditEventsResponseSchema,
  RootDataUsageReportResponseSchema,
  RootIdentitiesResponseSchema,
  RootIdentityDetailResponseSchema,
  RootIdentityOrganizationsResponseSchema,
  RootIdentitySuspensionResponseSchema,
  RootJobRunResponseSchema,
  RootJobRunsResponseSchema,
  RootJobsResponseSchema,
  RootOpsHealthReportResponseSchema,
  RootOrganizationDetailResponseSchema,
  RootOrganizationIdentitiesResponseSchema,
  RootOrganizationRevenuecatEventsResponseSchema,
  RootOrganizationsResponseSchema,
  RootRevenuecatEventsReportResponseSchema,
} from "@tearleads/validators/response";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";

const NOT_AVAILABLE: RootRequestOutcome<never> = {
  message: "The current session is not a platform operator.",
  ok: false,
  status: null,
};

const SESSION_CHANGED: RootRequestOutcome<never> = {
  message: "The session changed while the request was in flight.",
  ok: false,
  status: null,
};

interface RootPrincipalSnapshot {
  readonly fingerprint: string | null;
  readonly isAuthenticated: boolean;
  readonly isRoot: boolean;
  readonly userId: string | null;
}

function readRootPrincipal(tearleads: Tearleads): RootPrincipalSnapshot {
  const runtime = tearleads.runtime.input();
  return {
    fingerprint:
      runtime.crypto.signingFingerprint ??
      tearleads.identity.signingFingerprint ??
      null,
    isAuthenticated: runtime.auth.isAuthenticated,
    isRoot: runtime.auth.isRoot === true,
    userId: runtime.auth.userId ?? tearleads.session.userId ?? null,
  };
}

function sameRootPrincipal(
  left: RootPrincipalSnapshot,
  right: RootPrincipalSnapshot,
): boolean {
  return (
    left.fingerprint === right.fingerprint &&
    left.isAuthenticated === right.isAuthenticated &&
    left.isRoot === right.isRoot &&
    left.userId === right.userId
  );
}

function isRootAvailable(snapshot: RootPrincipalSnapshot): boolean {
  return snapshot.isAuthenticated && snapshot.isRoot;
}

function parseQueryLimit(
  limit: number | string | undefined,
): number | undefined {
  if (typeof limit === "number" && Number.isFinite(limit)) {
    return limit;
  }
  if (typeof limit === "string" && limit.length > 0) {
    const parsed = Number(limit);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseQueryBoolean(
  value: boolean | "false" | "true" | undefined,
): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

type RootRunner = <T>(
  input: Omit<EngineRemoteRootAdminInput, "isRoot">,
  parse: (data: Readonly<Record<string, unknown>>) => T,
) => Promise<RootRequestOutcome<T>>;

type RootBillingRunner = <T>(
  input: Omit<EngineRemoteRootBillingAdminInput, "isRoot">,
  parse: (data: Readonly<Record<string, unknown>>) => T,
) => Promise<RootRequestOutcome<T>>;

function isSessionUnchanged(
  started: RootPrincipalSnapshot,
  tearleads: Tearleads,
): boolean {
  const current = readRootPrincipal(tearleads);
  return isRootAvailable(current) && sameRootPrincipal(started, current);
}

async function runGuardedRootRequest<T>(
  tearleads: Tearleads,
  execute: () => Promise<Readonly<Record<string, unknown>>>,
  parse: (data: Readonly<Record<string, unknown>>) => T,
): Promise<RootRequestOutcome<T>> {
  const started = readRootPrincipal(tearleads);
  if (!isRootAvailable(started)) return NOT_AVAILABLE;
  try {
    const data = await execute();
    if (!isSessionUnchanged(started, tearleads)) return SESSION_CHANGED;
    return { data: parse(data), ok: true };
  } catch (error: unknown) {
    if (!isSessionUnchanged(started, tearleads)) return SESSION_CHANGED;
    return {
      message: unknownErrorMessage(error),
      ok: false,
      status: error instanceof EngineRemoteWorkflowError ? error.status : null,
    };
  }
}

function buildRootRunner(
  client: EngineClient,
  tearleads: Tearleads,
): RootRunner {
  return (input, parse) =>
    runGuardedRootRequest(
      tearleads,
      () => runEngineRemoteRootAdmin(client, { ...input, isRoot: true }),
      parse,
    );
}

function buildRootBillingRunner(
  client: EngineClient,
  tearleads: Tearleads,
): RootBillingRunner {
  return (input, parse) =>
    runGuardedRootRequest(
      tearleads,
      () => runEngineRemoteRootBillingAdmin(client, { ...input, isRoot: true }),
      parse,
    );
}

function buildRootDirectoryListings(
  run: RootRunner,
): Pick<
  Tearleads["root"],
  | "listAuditEvents"
  | "listDataUsageReport"
  | "listIdentities"
  | "listIdentityOrganizations"
  | "listOrganizations"
  | "listPendingBlobDeletions"
> {
  return {
    listAuditEvents: (query) => {
      const limit = parseQueryLimit(query?.limit);
      return run(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listAuditEvents",
          ...(query?.subjectId ? { subjectId: query.subjectId } : {}),
        },
        (data) => RootAuditEventsResponseSchema.parse(data),
      );
    },
    listDataUsageReport: (query) => {
      const limit = parseQueryLimit(query?.limit);
      return run(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listDataUsageReport",
          ...(query?.search ? { search: query.search } : {}),
        },
        (data) => RootDataUsageReportResponseSchema.parse(data),
      );
    },
    listIdentities: (query) => {
      const limit = parseQueryLimit(query?.limit);
      const rootOnly = parseQueryBoolean(query?.rootOnly);
      return run(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(query?.fingerprint ? { fingerprint: query.fingerprint } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listIdentities",
          ...(rootOnly !== undefined ? { rootOnly } : {}),
          ...(query?.userId ? { userId: query.userId } : {}),
        },
        (data) => RootIdentitiesResponseSchema.parse(data),
      );
    },
    listIdentityOrganizations: (userId) =>
      run(
        { operation: "listIdentityOrganizations", userId },
        (data) =>
          RootIdentityOrganizationsResponseSchema.parse(data).organizations,
      ),
    listOrganizations: (query) => {
      const limit = parseQueryLimit(query?.limit);
      return run(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listOrganizations",
          ...(query?.search ? { search: query.search } : {}),
        },
        (data) => RootOrganizationsResponseSchema.parse(data),
      );
    },
    listPendingBlobDeletions: (query) => {
      const limit = parseQueryLimit(query?.limit);
      return run(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listPendingBlobDeletions",
          ...(query?.organizationId
            ? { organizationId: query.organizationId }
            : {}),
        },
        (data) => PendingBlobDeletionsResponseSchema.parse(data),
      );
    },
  };
}

function buildRootOperationsListings(
  run: RootRunner,
  runBilling: RootBillingRunner,
): Pick<
  Tearleads["root"],
  | "listJobRuns"
  | "listJobs"
  | "listOrganizationIdentities"
  | "listOrganizationRevenuecatEvents"
  | "listRevenuecatEventsReport"
> {
  return {
    listJobRuns: (jobId, query) => {
      const limit = parseQueryLimit(query?.limit);
      return run(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          jobId,
          ...(limit !== undefined ? { limit } : {}),
          operation: "listJobRuns",
          ...(query?.status ? { status: query.status } : {}),
        },
        (data) => RootJobRunsResponseSchema.parse(data),
      );
    },
    listJobs: () =>
      run({ operation: "listJobs" }, (data) =>
        RootJobsResponseSchema.parse(data),
      ),
    listOrganizationIdentities: (organizationId, query) => {
      const limit = parseQueryLimit(query?.limit);
      return run(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listOrganizationIdentities",
          organizationId,
        },
        (data) => RootOrganizationIdentitiesResponseSchema.parse(data),
      );
    },
    listOrganizationRevenuecatEvents: (organizationId, query) => {
      const limit = parseQueryLimit(query?.limit);
      return runBilling(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listOrganizationRevenuecatEvents",
          organizationId,
        },
        (data) => RootOrganizationRevenuecatEventsResponseSchema.parse(data),
      );
    },
    listRevenuecatEventsReport: (query) => {
      const limit = parseQueryLimit(query?.limit);
      return runBilling(
        {
          ...(query?.cursor ? { cursor: query.cursor } : {}),
          ...(query?.disposition ? { disposition: query.disposition } : {}),
          ...(limit !== undefined ? { limit } : {}),
          operation: "listRevenuecatEventsReport",
        },
        (data) => RootRevenuecatEventsReportResponseSchema.parse(data),
      );
    },
  };
}

export function createEngineRootAdmin(
  client: EngineClient,
  tearleads: Tearleads,
): Tearleads["root"] {
  const run = buildRootRunner(client, tearleads);
  const runBilling = buildRootBillingRunner(client, tearleads);
  return {
    get isAvailable() {
      return isRootAvailable(readRootPrincipal(tearleads));
    },
    ...buildRootDirectoryListings(run),
    ...buildRootOperationsListings(run, runBilling),
    liftIdentitySuspension: (userId) =>
      run(
        { operation: "liftIdentitySuspension", userId },
        (data) => RootIdentitySuspensionResponseSchema.parse(data).identity,
      ),
    loadIdentity: (userId) =>
      run({ operation: "getIdentity", userId }, (data) =>
        RootIdentityDetailResponseSchema.parse(data),
      ),
    loadJobRun: (jobId, runId) =>
      run({ jobId, operation: "getJobRun", runId }, (data) =>
        RootJobRunResponseSchema.parse(data),
      ),
    loadOpsHealthReport: () =>
      run({ operation: "getOpsHealthReport" }, (data) =>
        RootOpsHealthReportResponseSchema.parse(data),
      ),
    loadOrganization: (organizationId) =>
      run({ operation: "getOrganization", organizationId }, (data) =>
        RootOrganizationDetailResponseSchema.parse(data),
      ),
    loadOrganizationDataUsage: (organizationId) =>
      run({ operation: "getOrganizationDataUsage", organizationId }, (data) =>
        OrganizationDataUsageResponseSchema.parse(data),
      ),
    suspendIdentity: (userId) =>
      run(
        { operation: "suspendIdentity", userId },
        (data) => RootIdentitySuspensionResponseSchema.parse(data).identity,
      ),
  };
}
