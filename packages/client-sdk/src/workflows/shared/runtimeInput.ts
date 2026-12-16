import type { EncapsulationKeyPair, SigningKeyPair } from "@tearleads/crypto";
import type {
  BlobByteSourceInput,
  BlobStore,
} from "../../data/blobs/blobContracts";

export type { BlobByteSourceInput };

import type { BlobThumbnailRuntime } from "../../data/blobs/blobThumbnails";
import type { DocumentProjectorRegistry } from "../../data/documents/documentKinds";
import type { DomainScope } from "../../data/shared/domainScope";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import type { UnwrapSecretKey } from "../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../data/sqlite/sqlSchema";

export type WorkflowRuntimeDatabaseStatus =
  | "idle"
  | "ready"
  | "error"
  | "terminated";

export interface WorkflowRuntimeAuthInput {
  /** Server-backed personal organization; independent of organizationId. */
  readonly defaultOrganizationId?: string | null;
  /** Session root identity, independent of a document/pane target. */
  readonly rootContainerId?: string | null | undefined;
  readonly isAuthenticated: boolean;
  /** Platform-operator flag from the server; the API enforces root access. */
  readonly isRoot?: boolean | undefined;
  readonly organizationId: string | null;
  readonly userId: string | null;
}

export interface WorkflowRuntimeCryptoInput {
  /**
   * The device key access events and write headers are signed with, and the
   * device name they carry. Null or absent signs them with the root key.
   */
  readonly artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
        readonly publicKey?: Uint8Array | undefined;
      }
    | null
    | undefined;
  readonly encapsulationKeyPair: EncapsulationKeyPair | null;
  readonly signingFingerprint: string | null;
  readonly signingKeyPair: SigningKeyPair | null;
  /**
   * Enrolled user-key-epoch encryption secret keys, newest epoch first.
   * Present (possibly empty before enrollment or after removal) when a real
   * client manages device keys; omitted in bare test harnesses.
   */
  readonly userEncryptionSecretKeys?: readonly Uint8Array[] | undefined;
}

/**
 * The secret key(s) a workflow uses to unwrap user-addressed envelopes.
 * Real clients always supply `userEncryptionSecretKeys` from the local
 * device's `user_device_enrollments` row (so removed or unenrolled installs
 * never fall back to the root recovery key); bare test harnesses without
 * `userEncryptionSecretKeys` fall back to `encapsulationKeyPair.secretKey`.
 */
export function unwrapSecretKeysFromRuntimeCrypto(
  crypto: Pick<
    WorkflowRuntimeCryptoInput,
    "encapsulationKeyPair" | "userEncryptionSecretKeys"
  >,
): UnwrapSecretKey | null {
  if (crypto.userEncryptionSecretKeys !== undefined) {
    return crypto.userEncryptionSecretKeys.length > 0
      ? crypto.userEncryptionSecretKeys
      : null;
  }
  return crypto.encapsulationKeyPair?.secretKey ?? null;
}

export interface WorkflowRuntimeStateInput {
  readonly containerId: string | null;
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
