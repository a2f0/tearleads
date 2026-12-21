import type { EncapsulationKeyPair, SigningKeyPair } from "@tearleads/crypto";
import type {
  BlobByteSourceInput,
  BlobStore,
} from "../../data/blobs/blobContracts";

export type { BlobByteSourceInput };

import type { BlobThumbnailRuntime } from "../../data/blobs/blobThumbnails";
import type { DocumentProjectorRegistry } from "../../data/documents/documentKindTypes";
import type { DomainScope } from "../../data/shared/domainScope";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import type { ExecSql } from "../../data/sqlite/sqlExec";

export type WorkflowRuntimeDatabaseStatus =
  | "idle"
  | "ready"
  | "error"
  | "terminated";

export interface WorkflowRuntimeAuthInput {
  /** Server-backed personal organization; independent of organizationId. */
  readonly defaultOrganizationId?: string | null;
  /** The selected organization's root, once the engine has verified it. */
  readonly rootContainerId?: string | null | undefined;
  readonly isAuthenticated: boolean;
  /** Platform-operator flag from the server; the API enforces root access. */
  readonly isRoot?: boolean | undefined;
  readonly organizationId: string | null;
  readonly userId: string | null;
}

export interface WorkflowRuntimeCryptoInput {
  readonly encapsulationKeyPair: EncapsulationKeyPair | null;
  readonly signingFingerprint: string | null;
  /**
   * The root signing key, or null on an install that was paired or recovered.
   * Where a device is enrolled, its key signs instead, and the engine holds it.
   */
  readonly signingKeyPair: SigningKeyPair | null;
  /**
   * Enrolled user-key-epoch encryption secret keys, newest epoch first.
   * Present (possibly empty before enrollment or after removal) when a real
   * client manages device keys; omitted in bare test harnesses.
   */
  readonly userEncryptionSecretKeys?: readonly Uint8Array[] | undefined;
}

export interface WorkflowRuntimeStateInput {
  /** The selected folder, for display; `documentContainerId` takes writes. */
  readonly containerId: string | null;
  /**
   * Where new documents and system folders go: a root the engine verified, or
   * the one made on this device. Null until one is known.
   */
  readonly documentContainerId?: string | null | undefined;
  readonly domainScope: DomainScope;
  readonly events: ReadonlyArray<unknown>;
  readonly online: boolean;
  /** True while the current socket has acknowledged its container interest. */
  readonly serverEventsConnected?: boolean | undefined;
  /**
   * Increments after each acknowledged server-events interest declaration.
   * Unlike a boolean connection edge, this survives coalesced runtime
   * notifications and document stores retained while their host provider is
   * unmounted.
   */
  readonly serverEventsConnectionGeneration?: number | undefined;
  /**
   * The server-events connect attempt whose interest acknowledgement is
   * outstanding. A document opened meanwhile defers its startup probe to the
   * reconnect probe that acknowledgement arms; when the attempt ends without
   * one, the deferred probe runs.
   */
  readonly serverEventsPendingConnectAttempt?: number | undefined;
  /**
   * Per-pane CRDT peer-seed discriminator (e.g. the pane's local identity
   * namespace). Documents in distinct panes must derive distinct Loro peer ids;
   * absent/`null` means single-pane (bare scope). The document runtime factory
   * always populates it; other runtimes and test fixtures may omit it.
   */
  readonly peerScope?: string | null;
}

export interface WorkflowRuntimeInfraInput {
  readonly blobStore: BlobStore;
  readonly dbStatus: WorkflowRuntimeDatabaseStatus;
  readonly documentProjectors: DocumentProjectorRegistry;
  readonly execSql: ExecSql;
  /**
   * The identity's thumbnail cache and the host's renderer. Absent in
   * harnesses, which then neither draw nor remove thumbnails.
   */
  readonly thumbnails?: BlobThumbnailRuntime | undefined;
}

/**
 * Which half of an organization's sync a caller is about to run: `push` sends
 * local writes, `pull` fetches updates to a document the device already holds.
 */
export type RemoteSyncDirection = "push" | "pull";

export interface WorkflowRuntimeUtilInput {
  /**
   * Whether the organization's remote sync is held in `direction`, `push`
   * unless given. A billing block holds only pushes; a sync pause the user
   * chose holds both. Held writes stay queued.
   */
  readonly isRemoteSyncBlocked?:
    | ((organizationId: string, direction?: RemoteSyncDirection) => boolean)
    | undefined;
  readonly log: (message: string) => void;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly reportSecurityIncident: SecurityIncidentReporter;
}

export interface WorkflowRuntimeGroups {
  readonly auth: WorkflowRuntimeAuthInput;
  readonly crypto: WorkflowRuntimeCryptoInput;
  readonly infra: WorkflowRuntimeInfraInput;
  readonly state: WorkflowRuntimeStateInput;
  readonly util: WorkflowRuntimeUtilInput;
}
