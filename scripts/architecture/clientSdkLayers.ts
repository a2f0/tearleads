import type { SubsystemLayers } from "./subsystemTypes";

/**
 * The client SDK subsystem layers (issue #2953), lowest first. A production
 * file may import at runtime only from a subsystem ranked below its own, so a
 * subsystem may not depend on one later in its own layer either. The layer
 * baseline is empty, so the subsystem graph is acyclic.
 */
export const clientSdkLayers: SubsystemLayers = [
  [
    "SDK Shared Utilities",
    "SQLite Runtime",
    "Sync Coordination",
    "Security Incident Detection",
  ],
  [
    "Identity & Session",
    "Principal Policy Contracts",
    "Keying Verification",
    "Principal Policy (client)",
  ],
  [
    "Document Projection Contracts",
    "Container Data",
    "Client Blob Storage",
    "Document Store & Sync",
    "Container Contents",
  ],
  [
    "Local Backup",
    "Organization Read Models",
    "Client Registration",
    "Sync Engine",
  ],
  [
    "Identity & Session Client",
    "Security Incident Client",
    "Blob Storage Client",
    "Document Store Client",
    "Organization Client",
    "Container Contents Client",
    "Device-First Sync Client",
    "Local Keyring",
    "Client Purchases",
    "Root Console Client",
    "Rust Engine Client",
    "SDK Runtime & Composition Root",
    "Rust Engine Workflows",
  ],
];
