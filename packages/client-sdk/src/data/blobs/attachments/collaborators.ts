import type { SecurityIncidentReporter } from "../../shared/securityIncidents";
import type { UnwrapSecretKey } from "../../shared/unwrapSecretKeys";
import type { ExecSql } from "../../sqlite/sqlSchema";
import type {
  BlobAttachmentApi,
  BlobAttachmentDetachApi,
  DocumentAttachmentHydrationApi,
} from "./types";

/** The API slices a `BlobAttachmentService` calls. */
export type BlobAttachmentServiceApi = BlobAttachmentApi &
  BlobAttachmentDetachApi &
  DocumentAttachmentHydrationApi;

/**
 * What a `BlobAttachmentService` binds for its lifetime, one documents runtime
 * snapshot: the executor and key material that snapshot carries, so a call
 * never mixes one snapshot's executor with another's key.
 */
export interface BlobAttachmentCollaborators {
  readonly api: BlobAttachmentServiceApi;
  readonly execSql: ExecSql;
  /** The local identity's encapsulation secret key; null before it has one. */
  readonly encapsulationSecretKey: UnwrapSecretKey | null;
  readonly log?: ((message: string) => void) | undefined;
  /**
   * The processed cursor a bind or detach citing `version` of a document may
   * carry, so an update this device voided does not refuse it. The documents
   * runtime reads the cursor its sync recorded; without this port every bind
   * and detach is checked against all committed updates.
   */
  readonly processedCursorFor?:
    | ((input: {
        readonly documentId: string;
        readonly version: string;
      }) => Promise<string | undefined>)
    | undefined;
  readonly reportSecurityIncident?: SecurityIncidentReporter | undefined;
}

/** The secret key for an operation that unwraps blob content keys. */
export function requireEncapsulationSecretKey(
  blobs: BlobAttachmentCollaborators,
  operation: string,
): UnwrapSecretKey {
  if (!blobs.encapsulationSecretKey) {
    throw new Error(`${operation} requires an encapsulation key`);
  }
  return blobs.encapsulationSecretKey;
}
