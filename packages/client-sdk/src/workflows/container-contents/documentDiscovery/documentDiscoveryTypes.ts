import type {
  ContainerDocumentHead,
  EffectiveAccessLevel,
  ReferencedPrincipalStateResponse,
  SyncWatermark,
} from "@tearleads/validators/response";

export interface ListedContainerDocument {
  createdAt: string;
  currentAccessEpoch: number;
  currentAccessStateHash: string;
  effectiveAccessLevel?: EffectiveAccessLevel | undefined;
  id: string;
  linkedContainerIds: string[];
  referencedPrincipals: ReferencedPrincipalStateResponse[];
  /** How many updates the server holds for the document. */
  updateCount: number;
  updatedAt: string;
}

/** One row of a heads-only listing: what a listing owes reads from. */
export type ListedContainerDocumentHead = ContainerDocumentHead;

export interface ListContainerDocumentsResponse {
  hasMore: boolean;
  /** The page's rows as heads, on a lane listed with `headsOnly`. */
  heads?: ListedContainerDocumentHead[] | undefined;
  items: ListedContainerDocument[];
  nextWatermark: SyncWatermark | null;
  tombstones: ReadonlyArray<{
    containerId: string;
    documentId: string;
    updatedAt: string;
  }>;
}

export type ContainerDocumentTombstone =
  ListContainerDocumentsResponse["tombstones"][number];

export interface VerifiedContainerDocumentTombstone
  extends ContainerDocumentTombstone {
  /** The verified head's link-set epoch, not below the local document epoch. */
  readonly accessEpoch: number;
  /** The verified head link set; it omits `containerId`. */
  readonly linkedContainerIds: ReadonlyArray<string>;
}

/**
 * What the document's signed head says about a listing tombstone.
 * - `verified`: the verified head link set omits the container; apply.
 * - `refuted`: the verified head still links the container; keep visible and retry.
 * - `unverified`: no verified head is available; hold, hide, retry later.
 * - `deferred`: not attempted this run (the per-run head-load cap); hold
 *   without counting an attempt, so the retry backoff does not grow.
 */
export type ContainerDocumentTombstoneVerdict =
  | {
      readonly kind: "verified";
      readonly tombstone: VerifiedContainerDocumentTombstone;
    }
  | {
      readonly kind: "refuted";
      /** The verified head link set, which contains the container. */
      readonly linkedContainerIds: ReadonlyArray<string>;
      readonly tombstone: ContainerDocumentTombstone;
    }
  | {
      readonly kind: "unverified";
      readonly tombstone: ContainerDocumentTombstone;
    }
  | {
      readonly kind: "deferred";
      readonly tombstone: ContainerDocumentTombstone;
    };

export type ContainerDocumentTombstoneVerifier = (
  tombstones: ReadonlyArray<ContainerDocumentTombstone>,
) => Promise<ReadonlyArray<ContainerDocumentTombstoneVerdict>>;

/** What one applied listing durably records for its lane. */
export interface ContainerDocumentListingRecord {
  /** The listing's next cursor; `null` keeps the stored one. */
  readonly watermark: SyncWatermark | null;
  /** True when the listing applied and no candidate in the lane is pending. */
  readonly settled: boolean;
}
