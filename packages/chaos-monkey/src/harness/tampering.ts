import { db } from "@tearleads/api/test-runtime";
import { wrapDekForRecipients } from "@tearleads/crypto";
import { type SQL, sql } from "drizzle-orm";

/** Puts a tampered row back as it was, as an operator repairing it would. */
export type Repair = () => Promise<void>;

type Row<Column extends string> = Readonly<Record<Column, unknown>>;

async function onlyRow<Column extends string>(
  query: SQL,
  label: string,
): Promise<Row<Column>> {
  const result: { rows: Row<Column>[] } = await db.execute(query);
  const [row] = result.rows;
  if (!row || result.rows.length !== 1)
    throw new Error(`Expected one ${label}`);
  return row;
}

function text(value: unknown, column: string): string {
  if (typeof value !== "string") throw new Error(`Expected ${column} text`);
  return value;
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

function flipMiddleChar(value: string): string {
  const middle = Math.floor(value.length / 2);
  const current = value[middle];
  const replacement = current === "a" ? "b" : "a";
  return `${value.slice(0, middle)}${replacement}${value.slice(middle + 1)}`;
}

/**
 * Flips one character of the ciphertext inside the newest committed update's
 * encrypted envelope for `documentId`, as a write below the API would. The
 * envelope keeps its fields and JSON shape, and the row keeps its sequence
 * and hashes, so only a device that checks the ciphertext can tell.
 */
export async function corruptNewestUpdate(documentId: string): Promise<Repair> {
  const row = await onlyRow<"id" | "data">(
    sql`SELECT id::text AS id, encrypted_data AS data
          FROM public.document_updates
         WHERE document_id = ${documentId}
         ORDER BY sequence DESC LIMIT 1`,
    "update",
  );
  const id = text(row.id, "update id");
  const original = text(row.data, "encrypted envelope");
  const ciphertext = text(
    field(JSON.parse(original), "ciphertext"),
    "envelope ciphertext",
  );
  const middle = Math.floor(ciphertext.length / 2);
  const flipped = `${ciphertext.slice(0, middle)}${ciphertext[middle] === "A" ? "B" : "A"}${ciphertext.slice(middle + 1)}`;
  const quoted = `"ciphertext":${JSON.stringify(ciphertext)}`;
  if (original.split(quoted).length !== 2) {
    throw new Error("Expected the ciphertext field once in the envelope");
  }
  const corrupted = original.replace(
    quoted,
    `"ciphertext":${JSON.stringify(flipped)}`,
  );
  await db.execute(
    sql`UPDATE public.document_updates SET encrypted_data = ${corrupted} WHERE id = ${id}`,
  );
  return async () => {
    await db.execute(
      sql`UPDATE public.document_updates SET encrypted_data = ${original} WHERE id = ${id}`,
    );
  };
}

/**
 * Adds a field to the newest signed access manifest of `objectId`, as a
 * write below the API would. The manifest's stored hash no longer covers its
 * state.
 */
export async function tamperNewestManifest(objectId: string): Promise<Repair> {
  const row = await onlyRow<"id" | "state">(
    sql`SELECT id::text AS id, state::text AS state
          FROM public.access_manifests
         WHERE object_id = ${objectId}
         ORDER BY epoch DESC LIMIT 1`,
    "access manifest",
  );
  const id = text(row.id, "manifest id");
  const original = text(row.state, "manifest state");
  const tampered = JSON.stringify({ ...JSON.parse(original), chaos: true });
  await db.execute(
    sql`UPDATE public.access_manifests SET state = ${tampered}::jsonb WHERE id = ${id}`,
  );
  return async () => {
    await db.execute(
      sql`UPDATE public.access_manifests SET state = ${original}::jsonb WHERE id = ${id}`,
    );
  };
}

/**
 * Flips one character of `membership_root` on the newest stored principal
 * policy state of `principalId`, leaving `state_hash` and all joins intact.
 * The stored header no longer matches its signed hash or signature.
 */
export async function tamperNewestPrincipalState(
  principalId: string,
): Promise<Repair> {
  const row = await onlyRow<"id" | "root">(
    sql`SELECT id::text AS id, membership_root AS root
          FROM public.principal_states
         WHERE principal_id = ${principalId}
         ORDER BY version DESC LIMIT 1`,
    "principal state",
  );
  const id = text(row.id, "principal state id");
  const original = text(row.root, "membership root");
  const tampered = flipMiddleChar(original);
  await db.execute(
    sql`UPDATE public.principal_states SET membership_root = ${tampered} WHERE id = ${id}`,
  );
  return async () => {
    await db.execute(
      sql`UPDATE public.principal_states SET membership_root = ${original} WHERE id = ${id}`,
    );
  };
}

/**
 * Adds a field to the newest signed user device-chain state of `userId`,
 * leaving `version` and `state_hash` columns intact so every lookup still
 * serves the row and verification catches the tampered signed state.
 */
export async function tamperNewestUserDeviceState(
  userId: string,
): Promise<Repair> {
  const row = await onlyRow<"version" | "state">(
    sql`SELECT version::text AS version, state::text AS state
          FROM public.user_device_states
         WHERE user_id = ${userId}
         ORDER BY version DESC LIMIT 1`,
    "user device state",
  );
  const version = BigInt(text(row.version, "device state version"));
  const original = text(row.state, "device state");
  const tampered = JSON.stringify({ ...JSON.parse(original), chaos: true });
  await db.execute(
    sql`UPDATE public.user_device_states
           SET state = ${tampered}::jsonb
         WHERE user_id = ${userId} AND version = ${version}`,
  );
  return async () => {
    await db.execute(
      sql`UPDATE public.user_device_states
             SET state = ${original}::jsonb
           WHERE user_id = ${userId} AND version = ${version}`,
    );
  };
}

export interface ForgedContainerKeyWrap {
  readonly containerKeyEpochId: string;
  readonly kemCipherText: string;
  readonly recipientId: string;
  readonly recipientKeyEpochId: string;
  readonly recipientKeyFingerprint: string;
  readonly recipientKind: "user";
  readonly wrapManifestHash: string;
  readonly wrappedKey: string;
}

/**
 * Injects an unsigned grant below the API for `targetUserId` on `containerId`
 * together with a forged ML-KEM-1024 container KEK wrap and a discovery
 * publication bump, so container discovery actually lists `containerId` to
 * `targetUserId` and serves a wrap matching their user encryption key.
 * Returns the forged wrap payload (so a scenario can also test a compromised
 * API serving it past server checks) and a repair that removes both injected
 * rows and bumps `containers.updated_at` forward again so discovery
 * republishes past the tampered watermark rather than rewinding it.
 */
export async function injectForgedGrant(input: {
  readonly containerId: string;
  readonly targetUserId: string;
}): Promise<{
  readonly forgedWrap: ForgedContainerKeyWrap;
  readonly repair: Repair;
}> {
  const head = await onlyRow<"manifestHash">(
    sql`SELECT manifest_hash AS "manifestHash"
          FROM public.access_manifest_heads
         WHERE object_kind = 'container' AND object_id = ${input.containerId}`,
    "container manifest head",
  );
  const manifestHash = text(head.manifestHash, "manifest hash");

  const kekEpoch = await onlyRow<"id">(
    sql`SELECT id
          FROM public.container_key_epochs
         WHERE container_id = ${input.containerId}
         ORDER BY key_epoch DESC LIMIT 1`,
    "container key epoch",
  );
  const containerKeyEpochId = text(kekEpoch.id, "container key epoch id");

  const targetHead = await onlyRow<
    "stateHash" | "keyEpoch" | "fingerprint" | "publicKey"
  >(
    sql`SELECT head.state_hash AS "stateHash",
               head.key_epoch::text AS "keyEpoch",
               head.user_encryption_key_fingerprint AS fingerprint,
               epoch.user_encryption_public_key AS "publicKey"
          FROM public.user_device_states head
          JOIN public.user_device_states epoch
            ON epoch.user_id = head.user_id
           AND epoch.key_epoch = head.key_epoch
           AND epoch.user_encryption_public_key IS NOT NULL
         WHERE head.user_id = ${input.targetUserId}
         ORDER BY head.version DESC LIMIT 1`,
    "target user encryption key",
  );
  const targetStateHash = text(targetHead.stateHash, "target state hash");
  const targetKeyEpoch = text(targetHead.keyEpoch, "target key epoch");
  const targetFingerprint = text(targetHead.fingerprint, "target fingerprint");
  const targetPublicKey = Buffer.from(
    text(targetHead.publicKey, "target public key"),
    "base64",
  );
  const recipientKeyEpochId = `user:${input.targetUserId}:${targetKeyEpoch}:${targetStateHash}`;

  const [wrapped] = await wrapDekForRecipients(
    crypto.getRandomValues(new Uint8Array(32)),
    [new Uint8Array(targetPublicKey)],
  );
  if (!wrapped) throw new Error("Expected a forged ML-KEM wrap");

  const forgedWrap: ForgedContainerKeyWrap = {
    containerKeyEpochId,
    kemCipherText: Buffer.from(wrapped.kemCipherText).toString("base64"),
    recipientId: input.targetUserId,
    recipientKeyEpochId,
    recipientKeyFingerprint: targetFingerprint,
    recipientKind: "user",
    wrapManifestHash: manifestHash,
    wrappedKey: Buffer.from(wrapped.wrappedKey).toString("base64"),
  };

  const grantRowId = crypto.randomUUID();
  const wrapRowId = crypto.randomUUID();

  await db.execute(
    sql`INSERT INTO public.access_manifest_container_grant_projection
          (id, manifest_hash, container_id, access_level, subject_type, subject_id)
        VALUES
          (${grantRowId}, ${manifestHash}, ${input.containerId}, 'write', 'user', ${input.targetUserId})`,
  );
  await db.execute(
    sql`INSERT INTO public.container_key_wraps
          (id, container_key_epoch_id, recipient_kind, recipient_id,
           recipient_key_epoch_id, recipient_key_fingerprint,
           kem_cipher_text, wrapped_key, wrap_manifest_hash)
        VALUES
          (${wrapRowId}, ${containerKeyEpochId}, 'user', ${input.targetUserId},
           ${recipientKeyEpochId}, ${targetFingerprint},
           ${forgedWrap.kemCipherText},
           ${forgedWrap.wrappedKey},
           ${manifestHash})`,
  );
  // Trigger `containers`' discovery_order stamp so discovery lists the folder past
  // any cursor `targetUserId` already holds.
  await db.execute(
    sql`UPDATE public.containers
           SET updated_at = now() + interval '1 second'
         WHERE id = ${input.containerId}`,
  );

  return {
    forgedWrap,
    repair: async () => {
      await db.execute(
        sql`DELETE FROM public.container_key_wraps WHERE id = ${wrapRowId}`,
      );
      await db.execute(
        sql`DELETE FROM public.access_manifest_container_grant_projection WHERE id = ${grantRowId}`,
      );
      await db.execute(
        sql`UPDATE public.containers
               SET updated_at = now() + interval '2 seconds'
             WHERE id = ${input.containerId}`,
      );
    },
  };
}
