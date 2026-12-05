import type { OrganizationDataUsageResponse } from "@tearleads/validators/response";
import {
  liftRootIdentitySuspension,
  listRootAuditEvents,
  listRootDataUsageReport,
  listRootIdentities,
  listRootIdentityOrganizations,
  listRootJobRuns,
  listRootJobs,
  listRootOrganizationIdentities,
  listRootOrganizationRevenuecatEvents,
  listRootOrganizations,
  listRootPendingBlobDeletions,
  listRootRevenuecatEventsReport,
  loadRootIdentity,
  loadRootJobRun,
  loadRootOpsHealthReport,
  loadRootOrganization,
  loadRootOrganizationDataUsage,
  type PendingBlobDeletionsPage,
  type RootAuditApi,
  type RootAuditEventsPage,
  type RootAuditEventsQueryInput,
  type RootDataUsageApi,
  type RootDataUsageReportPage,
  type RootIdentitiesApi,
  type RootIdentitiesPage,
  type RootIdentitiesQueryInput,
  type RootIdentity,
  type RootIdentityDetail,
  type RootIdentityOrganization,
  type RootJobRun,
  type RootJobRunsPage,
  type RootJobRunsQueryInput,
  type RootJobs,
  type RootJobsApi,
  type RootOpsHealthApi,
  type RootOpsHealthReport,
  type RootOrganizationDetail,
  type RootOrganizationIdentitiesPage,
  type RootOrganizationPageQueryInput,
  type RootOrganizationRevenuecatEventsPage,
  type RootOrganizationsApi,
  type RootOrganizationsPage,
  type RootOrganizationsQueryInput,
  type RootPendingBlobDeletionsApi,
  type RootPendingBlobDeletionsQueryInput,
  type RootRequestOutcome,
  type RootRevenuecatApi,
  type RootRevenuecatEventsQueryInput,
  type RootRevenuecatEventsReportPage,
  type RootRevenuecatEventsReportQueryInput,
  type RootSuspensionApi,
  suspendRootIdentity,
} from "../../workflows/root";
import type {
  WorkflowRuntimeAuthInput,
  WorkflowRuntimeCryptoInput,
} from "../../workflows/shared/runtimeInput";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import type { Session } from "../session/sessionTypes";

/**
 * Platform-operator lookups. Every call is refused locally unless the session
 * is authenticated and the server reported it as root at login; the API still
 * enforces root access on its own, so this gate only avoids doomed requests.
 */
type RootApi = RootIdentitiesApi &
  RootOrganizationsApi &
  RootDataUsageApi &
  RootOpsHealthApi &
  RootJobsApi &
  RootRevenuecatApi &
  RootAuditApi &
  RootPendingBlobDeletionsApi &
  RootSuspensionApi;

export interface Root {
  listPendingBlobDeletions(
    query?: RootPendingBlobDeletionsQueryInput,
  ): Promise<RootRequestOutcome<PendingBlobDeletionsPage>>;
  /** Recorded operator actions, newest first; each listing is recorded too. */
  listAuditEvents(
    query?: RootAuditEventsQueryInput,
  ): Promise<RootRequestOutcome<RootAuditEventsPage>>;
  loadOrganizationDataUsage(
    organizationId: string,
  ): Promise<RootRequestOutcome<OrganizationDataUsageResponse>>;
  listDataUsageReport(
    query?: RootOrganizationsQueryInput,
  ): Promise<RootRequestOutcome<RootDataUsageReportPage>>;
  /** Seat-sync, trial-expiry and purge trouble across every organization. */
  loadOpsHealthReport(): Promise<RootRequestOutcome<RootOpsHealthReport>>;
  /** Scheduled jobs with their schedules, latest runs, and health. */
  listJobs(): Promise<RootRequestOutcome<RootJobs>>;
  /** A job's recorded runs, newest first. */
  listJobRuns(
    jobId: string,
    query?: RootJobRunsQueryInput,
  ): Promise<RootRequestOutcome<RootJobRunsPage>>;
  /** One run with its steps and captured console output. */
  loadJobRun(
    jobId: string,
    runId: string,
  ): Promise<RootRequestOutcome<RootJobRun>>;
  /** RevenueCat deliveries that resolved to no organization or were ignored. */
  listRevenuecatEventsReport(
    query?: RootRevenuecatEventsReportQueryInput,
  ): Promise<RootRequestOutcome<RootRevenuecatEventsReportPage>>;
  /** An organization's RevenueCat deliveries, including transfers away. */
  listOrganizationRevenuecatEvents(
    organizationId: string,
    query?: RootRevenuecatEventsQueryInput,
  ): Promise<RootRequestOutcome<RootOrganizationRevenuecatEventsPage>>;
  listOrganizations(
    query?: RootOrganizationsQueryInput,
  ): Promise<RootRequestOutcome<RootOrganizationsPage>>;
  loadOrganization(
    organizationId: string,
  ): Promise<RootRequestOutcome<RootOrganizationDetail>>;
  listOrganizationIdentities(
    organizationId: string,
    query?: RootOrganizationPageQueryInput,
  ): Promise<RootRequestOutcome<RootOrganizationIdentitiesPage>>;
  /** Whether the current session may use the root surface at all. */
  readonly isAvailable: boolean;
  listIdentities(
    query?: RootIdentitiesQueryInput,
  ): Promise<RootRequestOutcome<RootIdentitiesPage>>;
  listIdentityOrganizations(
    userId: string,
  ): Promise<RootRequestOutcome<RootIdentityOrganization[]>>;
  loadIdentity(userId: string): Promise<RootRequestOutcome<RootIdentityDetail>>;
  /** Lets a suspended identity's devices sign in again. */
  liftIdentitySuspension(
    userId: string,
  ): Promise<RootRequestOutcome<RootIdentity>>;
  /**
   * Signs the identity out of every device and refuses its sign-in until the
   * suspension is lifted. The server refuses root identities. A session change
   * mid-flight leaves the outcome unknown; reload the identity to see it.
   */
  suspendIdentity(userId: string): Promise<RootRequestOutcome<RootIdentity>>;
}

/**
 * What the facade needs from the runtime: change notifications, the current
 * auth snapshot, the signing identity (which can change or vanish without
 * touching the session), and the api client. Narrower than the full runtime
 * so tests can drive it with a fake.
 */
export interface RootRuntime {
  /** The session's current auth token; a new one marks a fresh login. */
  authToken(): string | null;
  subscribe(listener: () => void): () => void;
  workflowInput(): {
    readonly apiClient: RootApi;
    readonly auth: WorkflowRuntimeAuthInput;
    readonly crypto: Pick<WorkflowRuntimeCryptoInput, "signingFingerprint">;
  };
}

/** The SDK's internal runtime, narrowed to what the root facade observes. */
export function rootRuntimeOf(
  runtime: Pick<InternalRuntime, "publicRuntime" | "workflowInput">,
  session: Pick<Session, "authToken">,
): RootRuntime {
  return {
    authToken: () => session.authToken,
    subscribe: (listener) => runtime.publicRuntime.subscribe(listener),
    workflowInput: () => runtime.workflowInput(),
  };
}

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

export function createRoot(runtimeService: RootRuntime): Root {
  const principal = () => {
    const runtime = runtimeService.workflowInput();
    return {
      fingerprint: runtime.crypto.signingFingerprint,
      isAuthenticated: runtime.auth.isAuthenticated,
      isRoot: runtime.auth.isRoot === true,
      userId: runtime.auth.userId,
    };
  };

  // Root standing belongs to the signing identity that authenticated, not to
  // whichever key pair is loaded now. The fingerprint is bound whenever a
  // login completes, which is observable as a new auth token carrying the
  // server's verdict, or when the session first becomes root. A principal
  // change without a new token (a key swap while the old token lingers)
  // unbinds root until the next login. Every principal change is also
  // counted as it happens, so a round trip such as logout then login, or a
  // switch to another identity and back, is still two changes even though
  // the endpoints match; a token renewal alone changes no principal, so a
  // retried lookup is still returned.
  let observed = principal();
  let observedToken = runtimeService.authToken();
  let boundFingerprint: string | null =
    observed.isAuthenticated && observed.isRoot ? observed.fingerprint : null;
  let lifecycle = 0;
  runtimeService.subscribe(() => {
    const next = principal();
    const token = runtimeService.authToken();
    const freshToken = token !== null && token !== observedToken;
    const wasRoot = observed.isAuthenticated && observed.isRoot;
    const isRootNow = next.isAuthenticated && next.isRoot;
    const changed =
      next.fingerprint !== observed.fingerprint ||
      next.isAuthenticated !== observed.isAuthenticated ||
      next.isRoot !== observed.isRoot ||
      next.userId !== observed.userId;
    if (changed) {
      lifecycle += 1;
    }
    if (!isRootNow) {
      boundFingerprint = null;
    } else if (freshToken || !wasRoot) {
      boundFingerprint = next.fingerprint;
    } else if (changed) {
      boundFingerprint = null;
    }
    observed = next;
    observedToken = token;
  });

  const activeApi = (): RootApi | null => {
    const runtime = runtimeService.workflowInput();
    return runtime.auth.isAuthenticated &&
      runtime.auth.isRoot === true &&
      boundFingerprint !== null &&
      runtime.crypto.signingFingerprint === boundFingerprint
      ? runtime.apiClient
      : null;
  };

  const guarded: GuardedRootRequest = async (request) => {
    const api = activeApi();
    if (!api) {
      return NOT_AVAILABLE;
    }
    const startedIn = lifecycle;
    const outcome = await request(api);
    if (activeApi() === null || lifecycle !== startedIn) {
      return SESSION_CHANGED;
    }
    return outcome;
  };

  return {
    get isAvailable() {
      return activeApi() !== null;
    },
    ...guardedRootCalls(guarded),
  };
}

type GuardedRootRequest = <Data>(
  request: (api: RootApi) => Promise<RootRequestOutcome<Data>>,
) => Promise<RootRequestOutcome<Data>>;

/** Every facade call, each run through the session's root gate. */
function guardedRootCalls(
  guarded: GuardedRootRequest,
): Omit<Root, "isAvailable"> {
  return {
    listPendingBlobDeletions: (query) =>
      guarded((api) => listRootPendingBlobDeletions(api, query)),
    listAuditEvents: (query) =>
      guarded((api) => listRootAuditEvents(api, query)),
    loadOrganizationDataUsage: (organizationId) =>
      guarded((api) => loadRootOrganizationDataUsage(api, organizationId)),
    listDataUsageReport: (query) =>
      guarded((api) => listRootDataUsageReport(api, query)),
    loadOpsHealthReport: () => guarded((api) => loadRootOpsHealthReport(api)),
    listJobs: () => guarded((api) => listRootJobs(api)),
    listJobRuns: (jobId, query) =>
      guarded((api) => listRootJobRuns(api, jobId, query)),
    loadJobRun: (jobId, runId) =>
      guarded((api) => loadRootJobRun(api, jobId, runId)),
    listRevenuecatEventsReport: (query) =>
      guarded((api) => listRootRevenuecatEventsReport(api, query)),
    listOrganizationRevenuecatEvents: (organizationId, query) =>
      guarded((api) =>
        listRootOrganizationRevenuecatEvents(api, organizationId, query),
      ),
    listOrganizations: (query) =>
      guarded((api) => listRootOrganizations(api, query)),
    loadOrganization: (organizationId) =>
      guarded((api) => loadRootOrganization(api, organizationId)),
    listOrganizationIdentities: (organizationId, query) =>
      guarded((api) =>
        listRootOrganizationIdentities(api, organizationId, query),
      ),
    listIdentities: (query) => guarded((api) => listRootIdentities(api, query)),
    listIdentityOrganizations: (userId) =>
      guarded((api) => listRootIdentityOrganizations(api, userId)),
    loadIdentity: (userId) => guarded((api) => loadRootIdentity(api, userId)),
    liftIdentitySuspension: (userId) =>
      guarded((api) => liftRootIdentitySuspension(api, userId)),
    suspendIdentity: (userId) =>
      guarded((api) => suspendRootIdentity(api, userId)),
  };
}
