import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentPeerOwners,
  organizationBilling,
} from "@tearleads/api-shared/schema";
import type { UnsignedWriteHeader } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  type DocumentCreateRequest,
  type DocumentSyncRequest,
  documentCreateSeedSyncRequest,
} from "@tearleads/validators/request";
import type { DocumentCreateResponse } from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_REQUEST_BYTES } from "@tearleads/validators/util";
import { eq } from "drizzle-orm";
import { buildChildCreateRequest } from "../../../test/helpers/containers/containerMutationArtifactKit";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import {
  createPlannedMetadataDocumentSeed,
  createSeededDocumentRequest,
} from "../../../test/helpers/documents/createDocumentFixtures";
import { signWithDocumentEnvelope } from "../../../test/helpers/documents/documentEnvelopeFixture";
import {
  expectDocumentRowAbsent,
  listStoredDocumentUpdateIds,
  postDocumentCreate,
  postDocumentRoute,
} from "../../../test/helpers/documents/routeFixtures";
import {
  asVerifiedContainerManifest,
  createDocumentRequest,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizations/organizationBilling";
import { OrganizationSyncDisabledError } from "../../workflows/billing/organizationSyncEligibility";
import {
  commitDocumentCreateSeedInTransaction,
  createDocumentWithExecutor,
} from "../../workflows/documents/mutations/createDocument";

async function setupSeededCreate(
  options: { readonly signedTargetHash?: string } = {},
) {
  const { owner, root } = await registeredRoot();
  const { documentId, request, updateId } = await createSeededDocumentRequest({
    owner,
    root,
    ...options,
  });
  const seed = request.initialSync;
  if (!seed) throw new Error("Expected a seed");
  return { documentId, owner, request, root, seed, updateId };
}

test("a seeded create commits its seed in the create transaction", async () => {
  const { owner, request, updateId } = await setupSeededCreate();

  const response = await postDocumentCreate(owner.token, request);
  expect(response.status).toBe(200);
  const created = (await response.json()) as DocumentCreateResponse;
  expect(created.initialSync?.acceptedOutgoingUpdateIds).toEqual([updateId]);
  expect(created.initialSync?.commitLsnMode).toBeDefined();
  expect(await listStoredDocumentUpdateIds(created.id)).toEqual([updateId]);
  // A new document has no committed peers, so the seed claims its own.
  const owners = await db
    .select({
      ownerDeviceId: documentPeerOwners.ownerDeviceId,
      ownerKeyFingerprint: documentPeerOwners.ownerKeyFingerprint,
      ownerUserId: documentPeerOwners.ownerUserId,
    })
    .from(documentPeerOwners)
    .where(eq(documentPeerOwners.documentId, created.id));
  expect(owners).toEqual([
    {
      ownerDeviceId: "root",
      ownerKeyFingerprint: owner.fingerprint,
      ownerUserId: owner.userId,
    },
  ]);
});

test("a seed skips its billing check only for the organization the create admitted", async () => {
  const { owner, request } = await setupSeededCreate();
  const { root: otherRoot } = await registeredRoot();
  const organizationId = String(Reflect.get(request.event, "organizationId"));
  await setTestOrganizationBillingLocal(organizationId);
  const seedAfterCreate = (syncEligibleOrganizationId: string) =>
    db.transaction(async (tx) => {
      const { created, createdDocumentSeed, lockedContainerHeads } =
        await createDocumentWithExecutor({
          executor: tx,
          fingerprint: owner.fingerprint,
          request,
          userId: owner.userId,
        });
      return commitDocumentCreateSeedInTransaction({
        create: request,
        createdDocumentSeed,
        documentId: created.id,
        executor: tx,
        fingerprint: owner.fingerprint,
        lockedContainerHeads,
        seed: request.initialSync,
        syncEligibleOrganizationId,
        userId: owner.userId,
      });
    });

  // Admitting another organization does not cover this one's lapsed billing.
  await expect(
    seedAfterCreate(
      asVerifiedContainerManifest(otherRoot.bundle).state.organizationId,
    ),
  ).rejects.toBeInstanceOf(OrganizationSyncDisabledError);
  // The organization the caller admitted is not checked twice.
  await expect(seedAfterCreate(organizationId)).resolves.toMatchObject({
    insertedUpdateIds: [expect.any(String)],
  });
});

test("a plain create reports no seed", async () => {
  const { owner, root } = await registeredRoot();
  const response = await postDocumentCreate(
    owner.token,
    await createDocumentRequest({ owner, root }),
  );
  expect(response.status).toBe(200);
  const created = (await response.json()) as DocumentCreateResponse;
  expect(created.initialSync).toBeUndefined();
  expect(await listStoredDocumentUpdateIds(created.id)).toEqual([]);
});

test("a seed the sync would refuse fails the whole create", async () => {
  // The update is signed against other targets than the create commits, so
  // the sync the seed stands for refuses its write header.
  const { documentId, owner, request } = await setupSeededCreate({
    signedTargetHash: "0".repeat(64),
  });

  const response = await postDocumentCreate(owner.token, request);
  expect(response.status).toBe(409);
  expect(((await response.json()) as { error?: string }).error).toBe(
    "write header target hash does not match expected hash",
  );
  await expectDocumentRowAbsent(documentId);
});

test("a create seed that names a sync field or precondition is refused", async () => {
  const { documentId, owner, request, seed } = await setupSeededCreate();

  // The sync takes everything but the update from the create, so a seed that
  // names a minLsn precondition is refused instead of committing without it.
  const response = await postDocumentCreate(owner.token, {
    ...request,
    initialSync: { ...seed, minLsn: "FFFFFFFF/FFFFFFFF" },
  });
  expect(response.status).toBe(400);
  await expectDocumentRowAbsent(documentId);
});

test("a create seed must hold exactly one update", async () => {
  const { owner, request, seed } = await setupSeededCreate();
  const [update] = seed.outgoingUpdates;
  if (!update) throw new Error("Expected a seed update");

  const response = await postDocumentCreate(owner.token, {
    ...request,
    initialSync: {
      ...seed,
      outgoingUpdates: [update, { ...update, id: crypto.randomUUID() }],
    },
  });
  expect(response.status).toBe(400);
});

test("replaying a seeded create reports the committed manifest", async () => {
  const { owner, request, updateId } = await setupSeededCreate();
  const first = await postDocumentCreate(owner.token, request);
  expect(first.status).toBe(200);
  const created = (await first.json()) as DocumentCreateResponse;

  // A lost response replays the same create; the client then adopts it and
  // its still-queued row syncs as an ordinary update.
  const replay = await postDocumentCreate(owner.token, request);
  expect(replay.status).toBe(409);
  expect(((await replay.json()) as { code?: string }).code).toBe(
    "document_manifest_already_exists",
  );
  expect(await listStoredDocumentUpdateIds(created.id)).toEqual([updateId]);
});

/** The seed as a client re-sends its row: the same id, freshly encrypted. */
async function reencryptedSeed(
  owner: TestUser,
  seed: DocumentSyncRequest,
): Promise<DocumentSyncRequest> {
  const [update] = seed.outgoingUpdates;
  if (!update) throw new Error("Expected a seed update");
  const { signature: _signature, ...header } = update.writeHeader;
  const { encryptedData, writeHeader } = await signWithDocumentEnvelope(
    "fresh-iv",
    header as unknown as UnsignedWriteHeader,
    owner.signing.signingPrivateKey,
  );
  return {
    ...seed,
    outgoingUpdates: [
      {
        ...update,
        encryptedData,
        writeHeader: writeHeader as unknown as Record<string, unknown>,
      },
    ],
  };
}

test("a committed seed re-sent by a sync takes the update-id conflict", async () => {
  const { owner, request, seed, updateId } = await setupSeededCreate();
  const first = await postDocumentCreate(owner.token, request);
  expect(first.status).toBe(200);
  const created = (await first.json()) as DocumentCreateResponse;

  // Only a byte-identical re-send is a retry of the seed; a sync carries the
  // whole request the seed stood for.
  const sync = documentCreateSeedSyncRequest(request, seed);
  const retried = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    sync,
  );
  expect(retried.status).toBe(200);

  // After a lost create response the adopted row syncs re-encrypted, so the
  // server cannot treat it as a retry of the seed; client recovery settles or
  // re-keys the row, and the duplicate ops import idempotently.
  const resent = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    await reencryptedSeed(owner, sync),
  );
  expect(resent.status).toBe(409);
  expect(((await resent.json()) as { code?: string }).code).toBe(
    "document_sync_update_id_conflict",
  );
  expect(await listStoredDocumentUpdateIds(created.id)).toEqual([updateId]);
});

/** Every field within its own bound; only the serialized seed is too large. */
function oversizedSeed(
  seed: NonNullable<DocumentCreateRequest["initialSync"]>,
): NonNullable<DocumentCreateRequest["initialSync"]> {
  const [update] = seed.outgoingUpdates;
  if (!update) throw new Error("Expected a seed update");
  return {
    ...seed,
    outgoingUpdates: [
      {
        ...update,
        encryptedData: "a".repeat(MAX_DOCUMENT_SYNC_REQUEST_BYTES - 64),
      },
    ],
  };
}

test("a create seed over the sync request limit is refused before the create", async () => {
  const { documentId, owner, request, seed } = await setupSeededCreate();

  const response = await postDocumentCreate(owner.token, {
    ...request,
    initialSync: oversizedSeed(seed),
  });
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toEqual({ error: "Invalid request" });
  await expectDocumentRowAbsent(documentId);
}, 30_000);

test("a container metadata seed over the sync request limit is refused", async () => {
  const { owner, root, seed } = await setupSeededCreate();

  const response = await postJson({
    path: "/containers/with-metadata-document",
    request: {
      container: await buildChildCreateRequest({ root, signer: owner }),
      initialMetadataSync: oversizedSeed(seed),
      metadataDocument: await createDocumentRequest({ owner, root }),
    },
    token: owner.token,
  });
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toEqual({ error: "Invalid request" });
}, 30_000);

test("initialSync and initialMetadataSync enforce recoveryRepublish authorization and record user-recovery owners", async () => {
  const { documentId, owner, request, root, seed } = await setupSeededCreate();
  const orgId = String(Reflect.get(request.event, "organizationId"));

  // Ordinary organization refuses recoveryRepublish on both document and container metadata seeds.
  const deniedDoc = await postDocumentCreate(owner.token, {
    ...request,
    initialSync: { ...seed, recoveryRepublish: true },
  });
  expect(deniedDoc.status).toBe(403);
  await expectDocumentRowAbsent(documentId);

  const metaPlan = await createPlannedMetadataDocumentSeed({ owner, root });
  const deniedMeta = await postJson({
    path: "/containers/with-metadata-document",
    request: {
      container: metaPlan.container,
      initialMetadataSync: {
        outgoingUpdates: metaPlan.seed.request.outgoingUpdates,
        recoveryRepublish: true,
      },
      metadataDocument: metaPlan.metadataDocument,
    },
    token: owner.token,
  });
  expect(deniedMeta.status).toBe(403);

  // Mark owner's personal organization as a billing-purge replacement target.
  await db.insert(organizationBilling).values({
    organizationId: randomUUID(),
    replacementOrganizationId: orgId,
    status: "purged",
  });

  const allowedDoc = await postDocumentCreate(owner.token, {
    ...request,
    initialSync: { ...seed, recoveryRepublish: true },
  });
  expect(allowedDoc.status).toBe(200);
  const createdDoc = (await allowedDoc.json()) as DocumentCreateResponse;
  const docOwners = await db
    .select({
      ownerDeviceId: documentPeerOwners.ownerDeviceId,
      ownerKeyFingerprint: documentPeerOwners.ownerKeyFingerprint,
      ownerUserId: documentPeerOwners.ownerUserId,
    })
    .from(documentPeerOwners)
    .where(eq(documentPeerOwners.documentId, createdDoc.id));
  expect(docOwners).toEqual([
    {
      ownerDeviceId: "user-recovery",
      ownerKeyFingerprint: "user-recovery",
      ownerUserId: owner.userId,
    },
  ]);

  const allowedMeta = await postJson({
    path: "/containers/with-metadata-document",
    request: {
      container: metaPlan.container,
      initialMetadataSync: {
        outgoingUpdates: metaPlan.seed.request.outgoingUpdates,
        recoveryRepublish: true,
      },
      metadataDocument: metaPlan.metadataDocument,
    },
    token: owner.token,
  });
  expect(allowedMeta.status).toBe(200);
  const metaOwners = await db
    .select({
      ownerDeviceId: documentPeerOwners.ownerDeviceId,
      ownerKeyFingerprint: documentPeerOwners.ownerKeyFingerprint,
      ownerUserId: documentPeerOwners.ownerUserId,
    })
    .from(documentPeerOwners)
    .where(eq(documentPeerOwners.documentId, metaPlan.document.id));
  expect(metaOwners).toEqual([
    {
      ownerDeviceId: "user-recovery",
      ownerKeyFingerprint: "user-recovery",
      ownerUserId: owner.userId,
    },
  ]);
}, 30_000);
