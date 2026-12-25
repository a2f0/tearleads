import {
  blobStorageClientSurface,
  blobStorageSurface,
  containerContentsClientSurface,
  containerContentsSurface,
  containerDataSurface,
  deviceFirstClientSurface,
  documentProjectionContractsSurface,
  documentStoreClientSurface,
  documentStoreSurface,
  identitySessionClientSurface,
  identitySurface,
  keyingVerificationSurface,
  localBackupSurface,
  localKeyringSurface,
  organizationClientSurface,
  organizationReadModelSurface,
  principalPolicySurface,
  purchasesSurface,
  registrationSurface,
  rootConsoleSurface,
  runtimeRootSurface,
  rustEngineClientSurface,
  rustEngineWorkflowsSurface,
  securityIncidentClientSurface,
  securityIncidentSurface,
  syncCoordinationSurface,
} from "./clientSdkSurfaces";
import { packageSourcePath } from "./dependencySourceRoots";
import type { Subsystem } from "./subsystemTypes";

const sdk = packageSourcePath.clientSdk;

/** The `packages/client-sdk` rows of the subsystem manifest in `subsystems.ts`. */
export const clientSdkSubsystems: readonly Subsystem[] = [
  {
    name: "Document Projection Contracts",
    package: "client-sdk",
    responsibility: "Public stable document ID derivation helpers.",
    seam: "data/documents/shared/stableDocumentId",
    paths: [`${sdk}/data/documents/shared/`],
    surface: documentProjectionContractsSurface,
  },
  {
    name: "Document Store & Sync",
    package: "client-sdk",
    responsibility:
      "Typed document contracts, projector registry, calendar/search projection helpers, edit attribution, env-file parsing, history/sync diagnostics, and DocumentStore type contracts.",
    seam: "data/documents; stores/documents/types; workflows/documents",
    paths: [
      `${sdk}/workflows/documents/`,
      `${sdk}/data/documents/documentAttachment.ts`,
      `${sdk}/data/documents/documentCalendarProjection.ts`,
      `${sdk}/data/documents/documentConstants.ts`,
      `${sdk}/data/documents/documentKindRegistry.ts`,
      `${sdk}/data/documents/documentKindTypes.ts`,
      `${sdk}/data/documents/documentRestore.ts`,
      `${sdk}/data/documents/documentRowTypes.ts`,
      `${sdk}/data/documents/documentSearchProjection.ts`,
      `${sdk}/data/documents/documentSummary.ts`,
      `${sdk}/data/documents/editAttribution.ts`,
      `${sdk}/data/documents/editAttributionBlame.ts`,
      `${sdk}/data/documents/editAttributionTypes.ts`,
      `${sdk}/data/documents/envFile.ts`,
      `${sdk}/stores/documents/`,
    ],
    surface: documentStoreSurface,
  },
  {
    name: "Document Store Client",
    package: "client-sdk",
    responsibility:
      "The tearleads.documents facade contract for the Rust-engine runtime shell.",
    seam: "tearleads.documents facade",
    paths: [`${sdk}/client/documents/`],
    surface: documentStoreClientSurface,
  },
  {
    name: "Container Contents Client",
    package: "client-sdk",
    responsibility:
      "The tearleads.containerContents facade contract for the Rust-engine runtime shell.",
    seam: "tearleads.containerContents facade",
    paths: [`${sdk}/client/containerContents/`],
    surface: containerContentsClientSurface,
  },
  {
    name: "Organization Client",
    package: "client-sdk",
    responsibility:
      "The tearleads.organizations facade contract for the Rust-engine runtime shell.",
    seam: "tearleads.organizations facade",
    paths: [`${sdk}/client/organizations/`],
    surface: organizationClientSurface,
  },
  {
    name: "Blob Storage Client",
    package: "client-sdk",
    responsibility:
      "The tearleads.blobs and tearleads.thumbnails facades: active blob store selection and thumbnail preferences for the host.",
    seam: "tearleads.blobs facade",
    paths: [`${sdk}/client/blobs/`],
    surface: blobStorageClientSurface,
  },
  {
    name: "Device-First Sync Client",
    package: "client-sdk",
    responsibility:
      "The tearleads.deviceFirst facade contract for the Rust-engine runtime shell.",
    seam: "tearleads.deviceFirst facade",
    paths: [`${sdk}/client/deviceFirst/`],
    surface: deviceFirstClientSurface,
  },
  {
    name: "Identity & Session Client",
    package: "client-sdk",
    responsibility:
      "The tearleads.identity/session/devices/twoFactor/userIdentities facades: identity keypairs, engine-shell sessions, device pairing contracts, two-factor sign-in, and auth context for the host.",
    seam: "tearleads.identity/session/devices/twoFactor/userIdentities facades",
    paths: [
      `${sdk}/client/identity/`,
      `${sdk}/client/session/`,
      `${sdk}/client/twoFactor/`,
    ],
    surface: identitySessionClientSurface,
  },
  {
    name: "Security Incident Client",
    package: "client-sdk",
    responsibility:
      "The tearleads.securityIncidents facade: in-memory redacted incident reporting and host notifications.",
    seam: "tearleads.securityIncidents facade; onSecurityIncident callback",
    paths: [`${sdk}/client/securityIncidents/`],
    surface: securityIncidentClientSurface,
  },
  {
    name: "Container Contents",
    package: "client-sdk",
    responsibility:
      "Typed container tree, query, search, calendar, pending-write, remote container/document info, system-slot derivation, and sync-state contracts.",
    seam: "workflows/container-contents; stores/container-contents/types",
    paths: [
      `${sdk}/workflows/container-contents/`,
      `${sdk}/stores/container-contents/`,
    ],
    surface: containerContentsSurface,
  },
  {
    name: "Container Data",
    package: "client-sdk",
    responsibility: "Container path-depth limit refusal error contract.",
    seam: "data/containers/shared/containerPathLimits",
    paths: [`${sdk}/data/containers/`],
    surface: containerDataSurface,
  },
  {
    name: "Client Blob Storage",
    package: "client-sdk",
    responsibility:
      "Active blob store selection (ephemeral vs identity-namespaced), OPFS/memory/co-located-Rust byte stores, encrypted blob envelopes, thumbnail contracts, and blob bind trace diagnostics.",
    seam: "data/blobs; workflows/blobs/upload/bindTrace",
    paths: [`${sdk}/workflows/blobs/`, `${sdk}/data/blobs/`],
    surface: blobStorageSurface,
  },
  {
    name: "Local Backup",
    package: "client-sdk",
    responsibility:
      "Streamed .tbu backup format constants, header inspection, conflict error contracts, and progress/summary types.",
    seam: "data/backup",
    paths: [`${sdk}/data/backup/`],
    surface: localBackupSurface,
  },
  {
    name: "Organization Read Models",
    package: "client-sdk",
    responsibility:
      "Organization billing API workflows, profile/roster document metadata helpers, and typed org read-model contracts.",
    seam: "workflows/organizations",
    paths: [`${sdk}/workflows/organizations/`],
    surface: organizationReadModelSurface,
  },
  {
    name: "Root Console Client",
    package: "client-sdk",
    responsibility:
      "Root-only identity, organization, roster, billing, data usage, ops-health, scheduled job, RevenueCat webhook, and audit trail lookups and identity suspension, gated by the session's server-reported root flag.",
    seam: "tearleads.root facade; workflows/root",
    paths: [`${sdk}/workflows/root/`, `${sdk}/client/root/`],
    surface: rootConsoleSurface,
  },
  {
    name: "Principal Policy (client)",
    package: "client-sdk",
    responsibility:
      "Typed principal mutation error/shape contracts and initial group policy request builders.",
    seam: "data/principals",
    paths: [`${sdk}/data/principals/`],
    surface: principalPolicySurface,
  },
  {
    name: "Client Registration",
    package: "client-sdk",
    responsibility:
      "Registration organization ID derivation and legal-terms outdated refusal errors.",
    seam: "workflows/registration",
    paths: [`${sdk}/workflows/registration/`],
    surface: registrationSurface,
  },
  {
    name: "Identity & Session",
    package: "client-sdk",
    responsibility:
      "Identity link parsing/formatting, trust-domain resolution, candidate validation, and admission error contracts.",
    seam: "data/trustedUserIdentity",
    paths: [`${sdk}/data/trustedUserIdentity/`],
    surface: identitySurface,
  },
  {
    name: "Local Keyring",
    package: "client-sdk",
    responsibility:
      "The on-device keyring (manifest storage, scopes, sessions) and its PIN-code unlock support.",
    seam: "createLocalKeyring / createBrowserLocalKeyring exports",
    paths: [`${sdk}/client/localKeyring/`],
    surface: localKeyringSurface,
  },
  {
    name: "Client Purchases",
    package: "client-sdk",
    responsibility:
      "Provider-agnostic purchase capabilities for org sync billing: the PurchasesCapability interface (provider-hosted flows) with the RevenueCat mapping core over an injectable backend, the DirectCheckoutCapability interface (an in-app payment element the app styles itself), and the unavailable stubs for both.",
    seam: "createRevenueCatPurchases / createUnavailablePurchases / createUnavailableDirectCheckout exports",
    paths: [`${sdk}/client/billing/`],
    surface: purchasesSurface,
  },
  {
    name: "SQLite Runtime",
    package: "client-sdk",
    responsibility:
      "The @tearleads/client-sdk/sqlite public worker-runtime entry point, database busy/unavailable classification, storage-persistence policies, statement observers, and the co-located Rust engine Dedicated Worker and dual-pack OPFS blob store.",
    seam: "@tearleads/client-sdk/sqlite subpath; data/sqlite",
    paths: [`${sdk}/data/sqlite/`, `${sdk}/sqlite/`],
  },
  {
    name: "Sync Coordination",
    package: "client-sdk",
    responsibility:
      "DomainScope, peer-seed derivation, download-history snapshots, sync-attention refusal taxonomy, and sync lane telemetry contracts.",
    seam: "data/sync; data/shared/domainScope",
    paths: [`${sdk}/data/sync/`, `${sdk}/data/shared/domainScope.ts`],
    surface: syncCoordinationSurface,
  },
  {
    name: "Keying Verification",
    package: "client-sdk",
    responsibility:
      "Stable UUID derivation and projection verification cancellation error contracts.",
    seam: "data/keying; data/keyingProjectionVerification/cancellation",
    paths: [`${sdk}/data/keyingProjectionVerification/`, `${sdk}/data/keying/`],
    surface: keyingVerificationSurface,
  },
  {
    name: "Security Incident Detection",
    package: "client-sdk",
    responsibility:
      "Redacted detection record types and predicates for terminal client trust-boundary verification failures.",
    seam: "data/shared/securityIncidents",
    paths: [`${sdk}/data/shared/securityIncidents.ts`],
    surface: securityIncidentSurface,
  },
  {
    name: "SDK Shared Utilities",
    package: "client-sdk",
    responsibility:
      "Helpers every layer uses with no subsystem of their own: error messages, record readers, synchronous @tearleads/core RPC clients, User Timing measures, the listener-set subscription primitive, per-key work queues, and the shell/workflow runtime input contracts.",
    seam: "direct import",
    paths: [
      `${sdk}/data/shared/errorMessage.ts`,
      `${sdk}/data/shared/recordReaders.ts`,
      `${sdk}/data/shared/rustClient.ts`,
      `${sdk}/data/shared/userTiming.ts`,
      `${sdk}/data/shared/listenerSet.ts`,
      `${sdk}/data/shared/keyedQueue.ts`,
      `${sdk}/workflows/shared/`,
    ],
  },
  {
    name: "Rust Engine Client",
    package: "client-sdk",
    responsibility:
      "Host-agnostic reactive EngineClient over the Rust engine ViewModel slice protocol, with explicit slice-fetch state transitions and worker, direct, and remote native-bridge transports.",
    seam: "createEngineClient; createWorkerEngineTransport; createDirectEngineTransport; createRemoteEngineTransport; remoteEngineOpenParams; createEngineIdentityKeys; createBrowserEngineIdentityKeys; createNativeEngineIdentityKeys",
    paths: [`${sdk}/engine/`],
    surface: rustEngineClientSurface,
  },
  {
    name: "Rust Engine Workflows",
    package: "client-sdk",
    responsibility:
      "React-free typed workflow facades and stores over EngineClient for auth, pairing, two-factor, organizations, policy mutations, container sharing, documents, and purged-organization recovery.",
    seam: "@tearleads/client-sdk/engine-workflows subpath",
    paths: [`${sdk}/engine-workflows/`],
    surface: rustEngineWorkflowsSurface,
  },
  {
    name: "SDK Runtime & Composition Root",
    package: "client-sdk",
    responsibility:
      "The createEngineRuntimeShell composition root and Tearleads contract, database/events/network/API-version/billing-gate state, logging, platform I/O capability contracts (NetworkStatusSource, FileSaver), and the package root entry point.",
    seam: "createEngineRuntimeShell(options); the package root index",
    paths: [
      `${sdk}/Tearleads.ts`,
      `${sdk}/TearleadsOptions.ts`,
      `${sdk}/client/index.ts`,
      `${sdk}/client/runtime/`,
      `${sdk}/client/host/`,
      `${sdk}/index.ts`,
    ],
    surface: runtimeRootSurface,
  },
];
