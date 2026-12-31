import { packageSourcePath } from "./dependencySourceRoots";
import type { Subsystem } from "./subsystemTypes";

const api = packageSourcePath.api;

/** The `packages/api` rows of the subsystem manifest in `subsystems.ts`. */
export const apiSubsystems: readonly Subsystem[] = [
  {
    name: "Containers",
    package: "api",
    responsibility:
      "Container CRUD, grant/revoke/rekey/move, accessible-container listing with sync paging, and writer-projection access resolution.",
    seam: "routes/containers via createContainersRouter; services/containers facade",
    paths: [
      `${api}/routes/containers/`,
      `${api}/services/containers/`,
      `${api}/workflows/containers/`,
    ],
  },
  {
    name: "Documents",
    package: "api",
    responsibility:
      "Document update storage, version-vector spans, commit LSN, and edit attribution.",
    seam: "routes/documents; services/documents facade",
    paths: [
      `${api}/routes/documents/`,
      `${api}/services/documents/`,
      `${api}/workflows/documents/`,
      `${api}/documents/`,
    ],
  },
  {
    name: "Blobs & Attachments",
    package: "api",
    responsibility:
      "Multipart staging, binding, reads, and blob store (local/S3).",
    seam: "routes/blobs; services/blobs; BlobObjectStore",
    paths: [
      `${api}/routes/blobs/`,
      `${api}/services/blobs/`,
      `${api}/workflows/blobs/`,
      `${api}/adapters/blobObjectStore.ts`,
      `${api}/adapters/defaultBlobObjectStore.ts`,
      `${api}/adapters/localS3Server.ts`,
      `${api}/adapters/signedMemoryBlobObjectStore.ts`,
      `${api}/adapters/s3BlobObjectStore.ts`,
      `${api}/adapters/s3BlobDownloadUrl.ts`,
      `${api}/adapters/s3BlobUploadUrl.ts`,
      `${api}/adapters/s3BlobObjectStreams.ts`,
    ],
  },
  {
    name: "Organizations",
    package: "api",
    responsibility:
      "Org directory, profile, roster, groups, container grants, and data-usage read models and mutations.",
    seam: "routes/organizations; services/organizations facade",
    paths: [
      `${api}/routes/organizations/`,
      `${api}/services/organizations/`,
      `${api}/workflows/organizations/`,
    ],
  },
  {
    name: "Billing",
    package: "api",
    responsibility:
      "Per-organization billing lifecycle (local/trial/active), the free-sync trial, and the sync-eligibility gate that fronts server sync.",
    seam: "routes/billing via createBillingRouter; services/billing facade",
    paths: [
      `${api}/billing/`,
      `${api}/routes/billing/`,
      `${api}/services/billing/`,
      `${api}/workflows/billing/`,
    ],
  },
  {
    name: "Principals",
    package: "api",
    responsibility:
      "Principal policy projection and current-policy reads, principal state, and member-envelope writes for managed groups/organizations.",
    seam: "routes/principals; services/principals facade",
    paths: [
      `${api}/routes/principals/`,
      `${api}/services/principals/`,
      `${api}/workflows/principals/`,
      `${api}/workflows/regainedAccessTombstones.ts`,
    ],
  },
  {
    name: "Auth & Registration",
    package: "api",
    responsibility:
      "Challenge-response login, user registration, logout, session listing, and the websocket-ticket minting endpoint.",
    seam: "routes/auth; services/auth facade",
    paths: [
      `${api}/routes/auth/`,
      `${api}/services/auth/`,
      `${api}/workflows/auth/`,
    ],
  },
  {
    name: "Root Administration",
    package: "api",
    responsibility:
      "Root-gated staff lookups of identities, activity, sessions, organizations, billing, synced data usage, RevenueCat webhook deliveries, cross-organization billing maintenance health, and scheduled job schedules and run history, plus suspension of non-root identities, each recorded in the root audit trail before it is answered, and the audit trail listing.",
    seam: "routes/root via createRootRouter; services/root facade; middleware/root.ts",
    paths: [
      `${api}/routes/root/`,
      `${api}/services/root/`,
      `${api}/workflows/root/`,
      `${api}/middleware/root.ts`,
    ],
  },
  {
    name: "Transparency",
    package: "api",
    responsibility:
      "RFC 6962 transparency log sequencing, checkpoint signing, C2SP witnessing, height-8 Merkle tiles, proof reads, and monitor entry feeds.",
    seam: "routes/transparency via createTransparencyRouter; services/transparency facade",
    paths: [
      `${api}/routes/transparency/`,
      `${api}/services/transparency/`,
      `${api}/workflows/transparency/`,
    ],
  },
  {
    name: "Access Plane & Keying",
    package: "api",
    responsibility:
      "The encrypted access plane: signed access manifests, KEK state, content-key bundles, principal state, and the access-event/manifest projection codec.",
    seam: "access/read/*.ts and access/write/*.ts facades (composed only by workflows)",
    paths: [
      `${api}/access/`,
      `${api}/keyingProjectionManifestRecords.ts`,
      `${api}/keyingProjectionRecords.ts`,
      `${api}/keyingProjectionSchemas.ts`,
      `${api}/workflows/keyingReadAccess.ts`,
      `${api}/workflows/signerPublicKey.ts`,
    ],
  },
  {
    name: "Realtime Sync",
    package: "api",
    responsibility:
      "Process-local fan-out of published realtime events to interested sockets: the WS lifecycle, per-socket interest index, and upgrade tickets.",
    seam: "createRealtimeGateway, assembled and started by index.ts and the realtime hub Durable Object",
    paths: [
      `${api}/realtime/publishedRealtimeEvents.ts`,
      `${api}/realtime/realtimeGateway.ts`,
      `${api}/realtime/gatewayHibernation.ts`,
      `${api}/realtime/organizationInterestAuthorization.ts`,
      `${api}/realtime/containerInterestAccess.ts`,
      `${api}/realtime/containerInterestAdmission.ts`,
      `${api}/realtime/containerInterestAuthorization.ts`,
      `${api}/realtime/containerInterestDependencies.ts`,
      `${api}/realtime/containerInterestQueries.ts`,
      `${api}/realtime/containerInterestQueryValidity.ts`,
      `${api}/realtime/containerInterestRevalidation.ts`,
      `${api}/realtime/containerInterestTypes.ts`,
      `${api}/realtime/hintScoping.ts`,
      `${api}/realtime/movedContainerMemory.ts`,
      `${api}/realtime/organizationMembershipsRevision.ts`,
      `${api}/realtime/organizationReadModelCursor.ts`,
      `${api}/realtime/wsConnection.ts`,
      `${api}/realtime/wsOrganizationRouting.ts`,
      `${api}/realtime/wsRouting.ts`,
      `${api}/realtime/wsTicket.ts`,
      `${api}/realtime/wsIdentity.ts`,
      `${api}/realtime/wsSessionLiveness.ts`,
    ],
  },
  {
    name: "Session Lifecycle",
    package: "api",
    responsibility:
      "Bearer-token session storage, activity/IP tracking with a suspended-account and two-factor-requirement re-check, each request's two-factor standing, history request lifetime, request-IP binding, and session revocation (publish session_revoked).",
    seam: "middleware/session.ts (requireAuth) and realtime/sessionRevocation.ts",
    paths: [
      `${api}/middleware/requestIp.ts`,
      `${api}/middleware/requestLifetime.ts`,
      `${api}/utils/principalHistoryWork.ts`,
      `${api}/middleware/liveSessionUpdate.ts`,
      `${api}/middleware/session.ts`,
      `${api}/middleware/sessionActivity.ts`,
      `${api}/middleware/sessionDevice.ts`,
      `${api}/middleware/sessionTwoFactorStanding.ts`,
      `${api}/middleware/userActivity.ts`,
      `${api}/middleware/userSuspension.ts`,
      `${api}/realtime/sessionRevocation.ts`,
      `${api}/utils/requestTwoFactorStanding.ts`,
      `${api}/validators/session.ts`,
    ],
  },
  {
    name: "Service Runtime & Composition Root",
    package: "api",
    responsibility:
      "The HTTP composition root: Hono app assembly, the ApiServiceRuntime dependency object, the test override seam, and the Bun development server entry point.",
    seam: "routeApp.ts / routeAppDeps.ts; ApiServiceRuntime from services/runtime.ts",
    paths: [
      `${api}/routeApp.ts`,
      `${api}/routeAppDeps.ts`,
      `${api}/apiIdentityTrustDomain.ts`,
      `${api}/apiPublicOrigin.ts`,
      `${api}/apiTransparencyLogId.ts`,
      `${api}/corsOrigins.ts`,
      `${api}/diagnostics/`,
      `${api}/index.ts`,
      `${api}/appTestRuntime.ts`,
      `${api}/services/databaseWorkflowService.ts`,
      `${api}/services/identityBoundDatabaseWorkflowService.ts`,
      `${api}/services/runtime.ts`,
      `${api}/routes/health.ts`,
      `${api}/routes/errorResponse.ts`,
      `${api}/validators/headers.ts`,
      `${api}/validators/jsonRequest.ts`,
      `${api}/validators/pathParams.ts`,
      `${api}/validators/queryParams.ts`,
      `${api}/validators/requestBodyTooLarge.ts`,
      `${api}/validators/schema.ts`,
    ],
  },
  {
    name: "Infrastructure Adapters",
    package: "api",
    responsibility:
      "Effectful infrastructure boundaries other than blob storage: the key/value and pub/sub surface backed by the Workers Durable Objects, or by in-process state for the local server and tests.",
    seam: "adapters/keyValueStore.ts, adapters/pubSub.ts (closed over by factories)",
    paths: [
      `${api}/adapters/keyValueStore.ts`,
      `${api}/adapters/inMemoryKeyValueStore.ts`,
      `${api}/adapters/pubSub.ts`,
    ],
  },
  {
    name: "Scheduled Jobs",
    package: "api",
    responsibility:
      "The catalog of scheduled jobs (one per Cron trigger) and their steps, UTC cron evaluation, running a job's steps with per-step console capture, recording each run in job_runs, and pruning old runs.",
    seam: "jobs/catalog.ts and jobs/runJob.ts; services/jobs facade",
    paths: [`${api}/jobs/`, `${api}/services/jobs/`, `${api}/workflows/jobs/`],
  },
  {
    name: "Workers Runtime",
    package: "api",
    responsibility:
      "The Cloudflare Workers composition root: the fetch and scheduled entry, environment binding into process.env, the SQLite Durable Object key/value store, the realtime hub Durable Object that hosts the gateway, scheduled maintenance, and the Loro WebAssembly alias.",
    seam: "worker/index.ts (Wrangler main); adapters reach it through worker/environment.ts",
    paths: [`${api}/worker/`],
  },
  {
    name: "Shared Utilities",
    package: "api",
    responsibility:
      "Package-neutral helpers reused across subsystems: arrays, canonical JSON, cursor encoding, SHA-256, server secrets, manifest dependency traversal, bounded verification caching, SQL helpers, database error classification, transaction-held lock memos, and best-effort event publishing.",
    seam: "utils/* direct import",
    paths: [
      `${api}/utils/array.ts`,
      `${api}/utils/byteBudgetCache.ts`,
      `${api}/utils/canonicalJson.ts`,
      `${api}/utils/cursor.ts`,
      `${api}/utils/databaseErrors.ts`,
      `${api}/utils/postgresSql.ts`,
      `${api}/utils/publishBestEffort.ts`,
      `${api}/utils/serverSecrets.ts`,
      `${api}/utils/sha256.ts`,
      `${api}/utils/storedAccessEventVerification.ts`,
      `${api}/utils/storedManifestGraph.ts`,
      `${api}/utils/transactionLocks.ts`,
    ],
  },
];
