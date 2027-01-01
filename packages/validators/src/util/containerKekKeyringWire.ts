import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import { boundedStringSchema, loosePlainObject } from "../schema";
import { base64Length } from "./protocol";

/**
 * Shared wire arithmetic for sealed container KEK keyrings.
 *
 * These numbers define the exact-length equality every layer enforces: the
 * server rejects a rotation whose sealed keyring ciphertext differs from
 * `sealedContainerKekKeyringBytes(keyEpoch)`, and response guards reject any
 * blob over the `MAX_CONTAINER_KEY_EPOCH` ceiling before cryptographic work.
 * `@tearleads/crypto` consumes these same constants for seal/open, so the
 * equation has one definition. The overhead constant is the AES-GCM tag.
 */
export const MAX_CONTAINER_KEY_EPOCH = 65536;
export const SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES = 8;
export const SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES = 64;
export const SEALED_CONTAINER_KEK_KEYRING_AEAD_OVERHEAD_BYTES = 16;

/**
 * The exact sealed length of a keyring that holds `keyEpoch - 1` predecessors:
 * its header, one entry each, and the AEAD tag.
 */
export function sealedKeyringBytes(
  keyEpoch: number,
  layout: {
    readonly aeadOverheadBytes: number;
    readonly entryBytes: number;
    readonly headerBytes: number;
  },
): number {
  return (
    layout.headerBytes +
    (keyEpoch - 1) * layout.entryBytes +
    layout.aeadOverheadBytes
  );
}

export function sealedContainerKekKeyringBytes(keyEpoch: number): number {
  return sealedKeyringBytes(keyEpoch, {
    aeadOverheadBytes: SEALED_CONTAINER_KEK_KEYRING_AEAD_OVERHEAD_BYTES,
    entryBytes: SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES,
    headerBytes: SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES,
  });
}

/** Parse ceiling: the base64 length of a keyring sealed at the epoch cap. */
export const MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH = base64Length(
  sealedContainerKekKeyringBytes(MAX_CONTAINER_KEY_EPOCH),
);

const AES_GCM_IV_BASE64_LENGTH = base64Length(12);
const ContainerKekKeyringVersionSchema = registerJsonSchemaFragment(
  z.custom<number>((value) => value === 1),
  { const: 1, type: "number" },
);

export const ContainerKekKeyringWireRecordSchema = loosePlainObject({
  containerId: z.string(),
  containerKeyEpochId: z.string(),
  iv: boundedStringSchema(AES_GCM_IV_BASE64_LENGTH),
  sealed: boundedStringSchema(MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH),
  sealingSuite: z.string(),
  version: ContainerKekKeyringVersionSchema,
});

/**
 * Structural bound applied before any allocation-heavy or cryptographic work.
 * Content verification (exact length for the epoch, AEAD, per-entry
 * commitments) happens in `@tearleads/crypto`; this guard only bounds a
 * hostile payload.
 */
export function isContainerKekKeyringWireRecord(
  value: unknown,
): value is Record<string, unknown> {
  return ContainerKekKeyringWireRecordSchema.safeParse(value).success;
}

/**
 * Maximum epochs one kek-log page may serve. Recovery walks the log from the
 * newest page backward, so the page bound — not the container's lifetime
 * rotation count — determines a response's size.
 */
export const CONTAINER_KEK_LOG_PAGE_LIMIT = 256;

/**
 * Maximum signed container rekeys one document/blob write may carry inline.
 * Each rotation ships a keyring, which is O(its epoch) bytes, so an unbounded
 * batch is an unbounded request body.
 */
export const MAX_INLINE_CONTAINER_REKEYS = 16;

/**
 * Maximum descendant rekeys carried inline inside one container rotation or
 * group policy commit request. A rotation must re-key, in its own transaction,
 * every descendant strictly below the topmost rotated container that sits above
 * a directly granted container or holds (or sits above) a multi-linked document
 * (`>= 2` linked containers), so no writer ever waits on another device's write.
 *
 * Closures above this inline ceiling (up to `MAX_STAGED_CARRIED_REKEYS`, 1,024)
 * upload in bounded chunks (`MAX_STAGED_CARRIED_REKEYS_CHUNK`) to an uncommitted
 * carried-rekey stage and promote atomically inside the committing transaction.
 * The organization structural carry ceiling (`MAX_STAGED_CARRIED_REKEYS`) is
 * enforced at `share`, `link`, and `move` (counting every non-root structural
 * carry node in the organization — a superset of any single-container or group
 * rotation's carried closure) and never at `revoke` or `rekey`. Every reachable
 * tree therefore fits inside one committing transaction with no lazy remainder.
 *
 * Each carried rekey carries one ML-DSA-87 signature (~6.2 KiB base64), one
 * ML-KEM-1024 public key (~2.1 KiB base64), its parent ML-KEM-1024 wrap
 * (~2.1 KiB base64), path/policy references, and a sealed keyring (64 bytes per
 * retained epoch, ~85.3 bytes base64). Even a full 256-rekey inline batch at
 * multi-epoch histories stays comfortably inside the 32 MiB request ceiling
 * (`MAX_MULTIPART_BLOB_PART_BYTES`) and the single-request signature
 * verification budget.
 */
export const MAX_ROTATION_CONTAINER_REKEYS = 256;

/**
 * Maximum carried descendant rekeys uploaded in a single staged chunk request
 * (`#3602`). This is an item-count ceiling sized so typical multi-epoch chunks
 * stay well under the 32 MiB request body limit; uploads remain additionally
 * bounded by `MAX_MULTIPART_BLOB_PART_BYTES` (32 MiB), so chunked uploaders
 * pack fewer entries per chunk when individual keyrings approach
 * `MAX_CONTAINER_KEY_EPOCH` (65,536).
 */
export const MAX_STAGED_CARRIED_REKEYS_CHUNK = 64;

/**
 * Maximum carried descendant rekeys in one staged rotation (`#3602`), and the
 * organization structural carry ceiling enforced at `share`, `link`, and `move`.
 */
export const MAX_STAGED_CARRIED_REKEYS = 1024;

/** Lifetime of an uncommitted carried-rekey stage before expiry sweep (`#3602`). */
export const CARRIED_REKEY_STAGE_TTL_MS = 15 * 60 * 1000;

/** Maximum concurrent uncommitted carried-rekey stages per organization (`#3602`). */
export const MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG = 8;

/**
 * Maximum concurrent uncommitted carried-rekey stages one user may hold in an
 * organization (`#3602`), strictly below `MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG`
 * so a single writer cannot starve other writers or revoking administrators.
 */
export const MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_USER = 4;

/**
 * Maximum recipient envelopes one kek-log epoch may serve, applied PER EPOCH
 * so no epoch can be starved by another's width — a starved epoch is
 * indistinguishable from an unaddressed one and would surface as a false
 * `no-addressed-envelope` recovery failure.
 *
 * Recovery needs ONE openable anchor per epoch, not every envelope, and the
 * ranking puts the requester's own direct wrap first, so this cap never costs
 * a usable anchor. Together with the epoch page limit it bounds the response
 * at page x cap rows regardless of how many recipients a container has
 * accumulated.
 */
export const CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT = 16;

/**
 * Maximum authorized principals a single kek-log read may scope wraps to.
 * A requester's principal set has no intrinsic ceiling and each entry adds a
 * clause, and bind parameters, to the statement.
 *
 * The requester's direct user envelope and their parent-container envelopes
 * are scoped outside this cap and rank ahead of principal wraps, so the bound
 * never costs the anchors openable without principal-policy state. Opening a
 * principal wrap needs that state regardless (see issue #1941).
 */
export const CONTAINER_KEK_LOG_PRINCIPAL_SCOPE_LIMIT = 64;
