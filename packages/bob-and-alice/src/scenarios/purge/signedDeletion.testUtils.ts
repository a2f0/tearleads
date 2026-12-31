import { db } from "@tearleads/api/test-runtime";
import {
  computeAccessEventBodyHash,
  computeAccessEventHash,
  signAccessEvent,
} from "@tearleads/crypto";
import type { Folder, User } from "../../harness/world";

type PathRow = {
  readonly manifest_hash: string;
  readonly organization_id: string;
};

const UUID = /^[0-9a-f-]{36}$/;

/** The current states of the folders from the root down to `folderId`. */
async function pathOf(folderId: string) {
  if (!UUID.test(folderId)) throw new Error("expected a folder id");
  const { rows } = await db.execute<PathRow>(`
    WITH RECURSIVE path (id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM containers WHERE id = '${folderId}'
      UNION ALL
      SELECT above.id, above.parent_id, path.depth + 1
      FROM containers above JOIN path ON above.id = path.parent_id
    )
    SELECT head.manifest_hash, head.organization_id
    FROM path JOIN access_manifest_heads head
      ON head.object_kind = 'container' AND head.object_id = path.id
    ORDER BY path.depth DESC`);
  return rows;
}

/**
 * `admin` signs that `folder` is deleted, and the server keeps that and does not
 * delete it: a dishonest server with an admin's help. From now on it has a proof
 * to show whenever it hides the folder.
 */
export async function signDeletionThatIsNotCarriedOut(
  admin: User,
  folder: Folder,
): Promise<void> {
  const signer = admin.devices[0]?.heldSecrets().artifactSigner;
  const path = await pathOf(folder.id);
  const target = path.at(-1);
  if (!signer || !target) throw new Error(`cannot sign for ${folder.name}`);
  const hashes = path.map(({ manifest_hash }) => manifest_hash);
  const body = {
    authorizingContainerManifestHashes: hashes,
    eventType: "container.delete",
  };
  const event = await signAccessEvent(
    {
      bodyHash: await computeAccessEventBodyHash(body),
      dependencyManifestHashes: hashes,
      eventId: crypto.randomUUID(),
      eventType: "container.delete",
      objectId: folder.id,
      objectKind: "container",
      organizationId: target.organization_id,
      previousManifestHash: target.manifest_hash,
      signedAt: new Date().toISOString(),
      signerDeviceId: signer.deviceName,
      signerKeyFingerprint: signer.fingerprint,
      signerUserId: admin.userId,
      version: 1,
    },
    signer.privateKey,
  );
  const row = {
    body,
    body_hash: event.bodyHash,
    created_at: event.signedAt,
    dependency_manifest_hashes: event.dependencyManifestHashes,
    event_hash: await computeAccessEventHash(event),
    event_id: event.eventId,
    event_type: event.eventType,
    id: crypto.randomUUID(),
    object_id: event.objectId,
    object_kind: event.objectKind,
    organization_id: event.organizationId,
    previous_manifest_hash: event.previousManifestHash,
    signature: event.signature,
    signed_at: event.signedAt,
    signer_device_id: event.signerDeviceId,
    signer_key_fingerprint: event.signerKeyFingerprint,
    signer_user_id: event.signerUserId,
    version: event.version,
  };
  const json = JSON.stringify(row).replaceAll("'", "''");
  await db.execute(`INSERT INTO access_events
    SELECT * FROM jsonb_populate_record(NULL::access_events, '${json}'::jsonb)`);
}
