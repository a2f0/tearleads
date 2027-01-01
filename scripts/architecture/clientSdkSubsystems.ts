import {
  clientSdkSurfaces,
  documentStorePublicDataFiles,
} from "./clientSdkSurfaces";
import { packageSourcePath } from "./dependencySourceRoots";
import { definePackageSubsystems, type Subsystem } from "./subsystemTypes";

/** The `packages/client-sdk` rows of the subsystem manifest in `subsystems.ts`. */
export const clientSdkSubsystems: readonly Subsystem[] =
  definePackageSubsystems(
    "client-sdk",
    packageSourcePath.clientSdk,
    [
      [
        "Document Projection Contracts",
        "Public stable document ID derivation helpers.",
        "data/documents/shared/stableDocumentId",
        ["data/documents/shared/"],
      ],
      [
        "Document Store & Sync",
        "Typed document contracts, projector registry, calendar/search projection helpers, env-file parsing, history/sync diagnostics, and DocumentStore type contracts.",
        "data/documents; stores/documents/types; workflows/documents",
        [
          "workflows/documents/",
          ...documentStorePublicDataFiles,
          "stores/documents/",
        ],
      ],
      [
        "Document Store Client",
        "The tearleads.documents facade contract for the Rust-engine runtime shell.",
        "tearleads.documents facade",
        ["client/documents/"],
      ],
      [
        "Container Contents Client",
        "The tearleads.containerContents facade contract for the Rust-engine runtime shell.",
        "tearleads.containerContents facade",
        ["client/containerContents/"],
      ],
      [
        "Organization Client",
        "The tearleads.organizations facade contract for the Rust-engine runtime shell.",
        "tearleads.organizations facade",
        ["client/organizations/"],
      ],
      [
        "Blob Storage Client",
        "The tearleads.blobs and tearleads.thumbnails facades: active blob store selection and thumbnail preferences for the host.",
        "tearleads.blobs facade",
        ["client/blobs/"],
      ],
      [
        "Device-First Sync Client",
        "The tearleads.deviceFirst facade contract for the Rust-engine runtime shell.",
        "tearleads.deviceFirst facade",
        ["client/deviceFirst/"],
      ],
      [
        "Identity & Session Client",
        "The tearleads.identity/session/devices/twoFactor/userIdentities facades: identity keypairs, engine-shell sessions, device pairing contracts, two-factor sign-in, and auth context for the host.",
        "tearleads.identity/session/devices/twoFactor/userIdentities facades",
        ["client/identity/", "client/session/", "client/twoFactor/"],
      ],
      [
        "Security Incident Client",
        "The tearleads.securityIncidents facade: in-memory redacted incident reporting and host notifications.",
        "tearleads.securityIncidents facade; onSecurityIncident callback",
        ["client/securityIncidents/"],
      ],
      [
        "Container Contents",
        "Typed container tree, query, search, calendar, pending-write, remote container/document info, system-slot derivation, and sync-state contracts.",
        "workflows/container-contents; stores/container-contents/types",
        ["workflows/container-contents/", "stores/container-contents/"],
      ],
      [
        "Container Data",
        "Container path-depth limit refusal error contract.",
        "data/containers/shared/containerPathLimits",
        ["data/containers/"],
      ],
      [
        "Client Blob Storage",
        "Active blob store selection (ephemeral vs identity-namespaced), OPFS/memory/co-located-Rust byte stores, encrypted blob envelopes, thumbnail contracts, and blob bind trace diagnostics.",
        "data/blobs; workflows/blobs/upload/bindTrace",
        ["workflows/blobs/", "data/blobs/"],
      ],
      [
        "Local Backup",
        "Streamed .tbu backup format constants, header inspection, conflict error contracts, and progress/summary types.",
        "data/backup",
        ["data/backup/"],
      ],
      [
        "Organization Read Models",
        "Organization billing API workflows, profile/roster document metadata helpers, and typed org read-model contracts.",
        "workflows/organizations",
        ["workflows/organizations/"],
      ],
      [
        "Root Console Client",
        "Root-only identity, organization, roster, billing, data usage, ops-health, scheduled job, RevenueCat webhook, and audit trail lookups and identity suspension, gated by the session's server-reported root flag.",
        "tearleads.root facade; workflows/root",
        ["workflows/root/", "client/root/"],
      ],
      [
        "Principal Policy (client)",
        "Typed principal mutation error/shape contracts.",
        "data/principals",
        ["data/principals/"],
      ],
      [
        "Client Registration",
        "Registration organization ID derivation and legal-terms outdated refusal errors.",
        "workflows/registration",
        ["workflows/registration/"],
      ],
      [
        "Identity & Session",
        "Identity link parsing/formatting, trust-domain resolution, candidate validation, and admission error contracts.",
        "data/trustedUserIdentity",
        ["data/trustedUserIdentity/"],
      ],
      [
        "Local Keyring",
        "The on-device keyring (manifest storage, scopes, sessions) and its PIN-code unlock support.",
        "createLocalKeyring / createBrowserLocalKeyring exports",
        ["client/localKeyring/"],
      ],
      [
        "Client Purchases",
        "Provider-agnostic purchase capabilities for org sync billing: the PurchasesCapability interface (provider-hosted flows) with the RevenueCat mapping core over an injectable backend, the DirectCheckoutCapability interface (an in-app payment element the app styles itself), and the unavailable stubs for both.",
        "createRevenueCatPurchases / createUnavailablePurchases / createUnavailableDirectCheckout exports",
        ["client/billing/"],
      ],
      [
        "SQLite Runtime",
        "The @tearleads/client-sdk/sqlite public worker-runtime entry point, database busy/unavailable classification, storage-persistence policies, statement observers, and the co-located Rust engine Dedicated Worker and dual-pack OPFS blob store.",
        "@tearleads/client-sdk/sqlite subpath; data/sqlite",
        ["data/sqlite/", "sqlite/"],
      ],
      [
        "Sync Coordination",
        "DomainScope, peer-seed derivation, download-history snapshots, sync-attention refusal taxonomy, and sync lane telemetry contracts.",
        "data/sync; data/shared/domainScope",
        ["data/sync/", "data/shared/domainScope.ts"],
      ],
      [
        "Keying Verification",
        "Stable UUID derivation and projection verification cancellation error contracts.",
        "data/keying; data/keyingProjectionVerification/cancellation",
        ["data/keyingProjectionVerification/", "data/keying/"],
      ],
      [
        "Security Incident Detection",
        "Redacted detection record types and predicates for terminal client trust-boundary verification failures.",
        "data/shared/securityIncidents",
        ["data/shared/securityIncidents.ts"],
      ],
      [
        "SDK Shared Utilities",
        "Helpers every layer uses with no subsystem of their own: error messages, record readers, synchronous @tearleads/core RPC clients, User Timing measures, the listener-set subscription primitive, per-key work queues, and the shell/workflow runtime input contracts.",
        "direct import",
        [
          "data/shared/errorMessage.ts",
          "data/shared/recordReaders.ts",
          "data/shared/rustClient.ts",
          "data/shared/userTiming.ts",
          "data/shared/listenerSet.ts",
          "data/shared/keyedQueue.ts",
          "workflows/shared/",
        ],
      ],
      [
        "Rust Engine Client",
        "Host-agnostic reactive EngineClient over the Rust engine ViewModel slice protocol, with explicit slice-fetch state transitions and worker, direct, and remote native-bridge transports.",
        "createEngineClient; createWorkerEngineTransport; createDirectEngineTransport; createRemoteEngineTransport; remoteEngineOpenParams; createEngineIdentityKeys; createBrowserEngineIdentityKeys; createNativeEngineIdentityKeys",
        ["engine/"],
      ],
      [
        "Rust Engine Workflows",
        "React-free typed workflow facades and stores over EngineClient for auth, pairing, two-factor, organizations, policy mutations, container sharing, documents, and purged-organization recovery.",
        "@tearleads/client-sdk/engine-workflows subpath",
        ["engine-workflows/"],
      ],
      [
        "SDK Runtime & Composition Root",
        "The createEngineRuntimeShell composition root and Tearleads contract, database/events/network/API-version/billing-gate state, logging, platform I/O capability contracts (NetworkStatusSource, FileSaver), and the package root entry point.",
        "createEngineRuntimeShell(options); the package root index",
        [
          "Tearleads.ts",
          "TearleadsOptions.ts",
          "client/index.ts",
          "client/runtime/",
          "client/host/",
          "index.ts",
        ],
      ],
    ],
    clientSdkSurfaces,
  );
