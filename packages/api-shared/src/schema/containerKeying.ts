import type { KekRecipientKind } from "@tearleads/crypto";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Container key-encryption-key epochs.
 *
 * A container KEK epoch represents the key material used to wrap document/blob
 * content keys for a container at a particular access-manifest state. The row
 * stores the verified container key-epoch header; the encrypted recipient
 * envelopes for that epoch live in `containerKeyWraps`.
 *
 * Key epochs are monotonic per container. Additive access changes may keep the
 * same epoch and refresh wraps, while revokes, rekeys, parent-key changes, or
 * other changes that require new key material advance the epoch.
 *
 * Columns:
 * - `id`: Crypto-level container key epoch id. This is the primary key and is
 *   referenced by content-key target rows. App-created ids use the
 *   `tearleads.container-kek.v2.sha256:<hash>` public-key commitment, binding
 *   the container id, numeric epoch, and derived ML-KEM wrapping public key.
 *   KEK holders independently derive that key from unwrapped material.
 * - `containerId`: Container whose KEK this epoch belongs to.
 * - `keyEpoch`: Monotonic numeric key epoch for the container.
 * - `accessManifestHash`: Container access manifest hash that this KEK state
 *   was verified against.
 * - `parentContainerKeyEpochId`: Parent container KEK epoch inherited by this
 *   container, or `null` for root containers.
 * - `predecessorContainerKeyEpochId`: Epoch this rotation replaced. With the
 *   four bridge columns below it forms the predecessor bridge, the
 *   append-only link from a successor epoch to its immediate predecessor that
 *   the sealed keyring is rebuilt from. All seven rotation columns are `null`
 *   on a container's first epoch and set on every later one.
 * - `predecessorBridgeVersion` / `predecessorBridgeSuite`: Bridge format
 *   version and wrapping suite, currently `1` and
 *   `tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek`.
 * - `predecessorBridgeIv` / `wrappedPredecessorKey`: Base64 AES-GCM IV and
 *   ciphertext of the predecessor's KEK encrypted under this epoch's KEK,
 *   authenticated with the container id and both epoch ids.
 * - `keyringIv` / `sealedKeyring`: Base64 AES-GCM IV and ciphertext of the
 *   container's complete predecessor key history, one entry per earlier
 *   epoch, sealed under this epoch's KEK. Written once per epoch; epoch
 *   lookups leave `sealedKeyring` unread unless they need the keyring.
 * - `createdByEventHash`: Access event hash that introduced this KEK state.
 * - `createdByManifestHash`: Access manifest hash produced by that event.
 * - `createdAt`: Server-side insertion timestamp.
 *
 * Indexes:
 * - `(containerId, keyEpoch)` is unique because a container can have one
 *   accepted KEK row per epoch. It also serves current epoch lookup by
 *   ordering `keyEpoch` descending.
 * - `predecessorContainerKeyEpochId` is unique so an epoch has at most one
 *   successor.
 */
export const containerKeyEpochs = pgTable(
  "container_key_epochs",
  {
    id: text("id").primaryKey(),
    containerId: uuid("container_id").notNull(),
    keyEpoch: integer("key_epoch").notNull(),
    accessManifestHash: text("access_manifest_hash").notNull(),
    parentContainerKeyEpochId: text("parent_container_key_epoch_id"),
    // The append-only bridge log: a successor epoch authenticates and
    // encrypts its immediate predecessor, written once at rotation and never
    // rewritten. This is the ground truth the sealed keyring snapshot is
    // rebuilt from; hot reads never walk it. Suite and version are persisted
    // per row so a future suite rotation is representable.
    predecessorContainerKeyEpochId: text("predecessor_container_key_epoch_id"),
    predecessorBridgeVersion: integer("predecessor_bridge_version"),
    predecessorBridgeSuite: text("predecessor_bridge_suite"),
    predecessorBridgeIv: text("predecessor_bridge_iv"),
    wrappedPredecessorKey: text("wrapped_predecessor_key"),
    // The snapshot: the container's complete predecessor key history sealed
    // under this epoch's KEK. Immutable per epoch; historical rows retain
    // their keyrings as the fallback ladder during rebuild.
    keyringIv: text("keyring_iv"),
    sealedKeyring: text("sealed_keyring"),
    createdByEventHash: text("created_by_event_hash").notNull(),
    createdByManifestHash: text("created_by_manifest_hash").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("container_key_epochs_container_epoch_idx").on(
      table.containerId,
      table.keyEpoch,
    ),
    uniqueIndex("container_key_epochs_predecessor_idx").on(
      table.predecessorContainerKeyEpochId,
    ),
    check(
      "container_key_epochs_rotation_artifacts_complete",
      sql`(
        (${table.predecessorContainerKeyEpochId} is null and ${table.predecessorBridgeVersion} is null and ${table.predecessorBridgeSuite} is null and ${table.predecessorBridgeIv} is null and ${table.wrappedPredecessorKey} is null and ${table.keyringIv} is null and ${table.sealedKeyring} is null)
        or
        (${table.predecessorContainerKeyEpochId} is not null and ${table.predecessorBridgeVersion} is not null and ${table.predecessorBridgeSuite} is not null and ${table.predecessorBridgeIv} is not null and ${table.wrappedPredecessorKey} is not null and ${table.keyringIv} is not null and ${table.sealedKeyring} is not null)
      )`,
    ),
  ],
);

/**
 * Recipient envelopes for a container KEK epoch.
 *
 * Each row stores one encrypted wrap of a container KEK to a recipient
 * principal. User recipients are backed by `users`; managed recipients such as
 * organizations and groups are backed by their current `principalStates` key. The verifier
 * treats the wrap set for a current KEK state as exact, so stale rows are
 * removed when a same-epoch recipient target is replaced.
 *
 * Columns:
 * - `id`: Surrogate database primary key.
 * - `containerKeyEpochId`: Container KEK epoch whose key material is wrapped.
 * - `recipientKind`: Recipient principal kind for the envelope.
 * - `recipientId`: Stable id of the recipient principal.
 * - `recipientKeyEpochId`: Recipient key epoch identifier used to encrypt the
 *   wrap. User recipient records supply this value and are checked by
 *   fingerprint; managed principal recipient ids are derived from their
 *   referenced principal head.
 * - `recipientKeyFingerprint`: Principal public-key fingerprint, or the
 *   signed parent epoch-record hash for a container recipient.
 * - `kemCipherText`: ML-KEM-1024 ciphertext for every recipient. Principal wraps use
 *   `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm`; parent-container
 *   wraps use `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm-parent-kek`.
 * - `wrappedKey`: Encrypted container KEK material for this recipient.
 * - `wrapManifestHash`: Access manifest hash whose current target set
 *   authorized this wrap.
 *
 * Indexes:
 * - `(containerKeyEpochId, recipientKind, recipientId,
 *   recipientKeyEpochId)` is unique so one recipient key has one wrap for an
 *   epoch. It also serves loading the full wrap set for an epoch.
 * - `(recipientKind, recipientId)` supports recipient-oriented lookup.
 */
export const containerKeyWraps = pgTable(
  "container_key_wraps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    containerKeyEpochId: text("container_key_epoch_id").notNull(),
    recipientKind: text("recipient_kind").$type<KekRecipientKind>().notNull(),
    recipientId: uuid("recipient_id").notNull(),
    recipientKeyEpochId: text("recipient_key_epoch_id").notNull(),
    recipientKeyFingerprint: text("recipient_key_fingerprint").notNull(),
    kemCipherText: text("kem_cipher_text").notNull(),
    wrappedKey: text("wrapped_key").notNull(),
    wrapManifestHash: text("wrap_manifest_hash").notNull(),
  },
  (table) => [
    uniqueIndex("container_key_wraps_epoch_recipient_idx").on(
      table.containerKeyEpochId,
      table.recipientKind,
      table.recipientId,
      table.recipientKeyEpochId,
    ),
    index("container_key_wraps_recipient_idx").on(
      table.recipientKind,
      table.recipientId,
    ),
  ],
);
