import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { computeBlobContentKeyTargetHash } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import {
  type ContainerMutationResponse,
  isContainerCreateWithMetadataDocumentResponse,
  isContainerMutationResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import { authenticate } from "../../../../test/helpers/authenticate";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../../test/helpers/blobAttachmentKit";
import { withMetadataDocumentForCreate } from "../../../../test/helpers/containerCreateRequests";
import { buildContainerGrantRequest } from "../../../../test/helpers/containerGrantMutation";
import { buildChildCreateRequest } from "../../../../test/helpers/containerMutationArtifactKit";
import { buildRekeyRequest } from "../../../../test/helpers/containerMutationRotations";
import { contentKeyEnvelopeFixture } from "../../../../test/helpers/contentKeyEnvelope";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../../test/helpers/registerUser";
import { getLatestBlobContentKeyBundle } from "../../../access/read/blobContentKeyStore";
import { resolveCurrentBlobKekTargets } from "../../../access/read/blobKekTargets";
import { rewrapDocumentBlobContentKeyInTransaction } from "../../../access/write/blobContentKeyStore";
import { routeApp } from "../../../routeApp";

type TestUser = ReturnType<typeof createTestUser>;

async function postJson(user: TestUser, path: string, body: unknown) {
  const response = await routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${user.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  const json = await response.json();
  invariant(isContainerMutationResponse(json), "expected container response");
  return json;
}

/** A child of `root` shared with `recipient` at `accessLevel`. */
async function createSharedChild(input: {
  accessLevel: "read" | "write";
  owner: TestUser;
  recipient: TestUser;
  root: StoredRootFixture;
}): Promise<ContainerMutationResponse> {
  const { owner, root } = input;
  const createdResponse = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await withMetadataDocumentForCreate({
          container: await buildChildCreateRequest({ root, signer: owner }),
          parent: root.bundle,
          signer: owner,
        }),
      ),
    },
  );
  expect(createdResponse.status).toBe(200);
  const createdJson = await createdResponse.json();
  invariant(
    isContainerCreateWithMetadataDocumentResponse(createdJson),
    "expected container response",
  );
  const child = createdJson.container;
  return postJson(
    owner,
    `/containers/${child.containerId}/share`,
    await buildContainerGrantRequest({
      accessLevel: input.accessLevel,
      parentKekState: root.kekState,
      previous: await accessManifestFromContainerResponse(child),
      previousContainerPath: [
        root.bundle,
        await accessManifestFromContainerResponse(child),
      ],
      previousKekState: await kekStateFromContainerResponse(child),
      recipient: input.recipient,
      signer: owner,
    }),
  );
}

async function asDestination(
  root: StoredRootFixture,
  shared: ContainerMutationResponse,
) {
  return {
    ...root,
    bundle: await accessManifestFromContainerResponse(shared),
    kekState: await kekStateFromContainerResponse(shared),
  };
}

// The positive half of `assertExistingBlobSourceAuthority`: a non-author with
// current read on a document actively binding the blob holds source authority
// for those bytes, so it may bind them to a document it can write.
test("a source reader binds only its destination and cannot replace foreign wraps after rotation", async () => {
  const owner = createTestUser();
  const reader = createTestUser();
  for (const user of [owner, reader]) {
    await registerUser(user);
    await authenticate(user);
  }
  let root = await bootstrapRoot(owner);
  const readable = await createSharedChild({
    accessLevel: "read",
    owner,
    recipient: reader,
    root,
  });
  const writable = await createSharedChild({
    accessLevel: "write",
    owner,
    recipient: reader,
    root,
  });
  root = await bootstrapRoot(owner);
  const source = await asDestination(root, readable);
  const sourcePath = [root.bundle, source.bundle];
  const bound = await createDocument({
    owner,
    root: source,
    containerPath: sourcePath,
  });
  const blobId = crypto.randomUUID();
  const original = await buildBind({
    blobId,
    containerPath: sourcePath,
    document: bound,
    owner,
    root: source,
    stagedBlob: await stageBlob(owner, blobId),
  });
  await bindForTest({ blobId, owner, request: original.request });

  const destination = await asDestination(root, writable);
  const destinationPath = [root.bundle, destination.bundle];
  const target = await createDocument({
    containerPath: destinationPath,
    owner: reader,
    root: destination,
  });
  const rebind = await buildBind({
    blobId,
    containerPath: destinationPath,
    contentKeyEpoch: 1,
    document: target,
    owner: reader,
    root: destination,
  });
  // Only the owner can rotate the source; the reader has no write authority there.
  await postJson(
    owner,
    `/containers/${readable.containerId}/rekey`,
    await buildRekeyRequest({
      parentKekState: root.kekState,
      previous: source.bundle,
      previousContainerPath: sourcePath,
      previousKekState: source.kekState,
      signer: owner,
    }),
  );
  const current = await resolveCurrentBlobKekTargets(blobId, db);
  const foreignTargets = current.targets.map((target) => ({
    ...target,
    ...contentKeyEnvelopeFixture("Blob", "foreign-replacement"),
  }));
  const targets = [
    ...foreignTargets,
    ...rebind.request.contentKeyBundle.targets,
  ];
  await expect(
    bindForTest({
      blobId,
      owner: reader,
      request: {
        ...rebind.request,
        contentKeyBundle: {
          ...rebind.request.contentKeyBundle,
          targets,
          targetHash: await computeBlobContentKeyTargetHash(
            targets.map(
              ({ wrappedKey: _key, wrappingMetadata: _metadata, ...target }) =>
                target,
            ),
          ),
        },
      },
    }),
  ).rejects.toThrow("Blob content-key target heads are stale");
  expect<unknown>(
    (await getLatestBlobContentKeyBundle(blobId, db))?.targets,
  ).toEqual(original.request.contentKeyBundle.targets);

  // The SDK submits only the new binding. The server carries A's old bytes exactly.
  await bindForTest({ blobId, owner: reader, request: rebind.request });

  const bundle = await getLatestBlobContentKeyBundle(blobId, db);
  expect(
    new Set(bundle?.targets.map((target) => target.documentId) ?? []),
  ).toEqual(new Set([bound.id, target.id]));
  expect<unknown>(
    bundle?.targets.filter((entry) => entry.documentId === bound.id),
  ).toEqual(original.request.contentKeyBundle.targets);
  // A's own later rewrap can still advance its epoch; B did not poison it.
  const ownTargets = foreignTargets.map((entry) => ({
    ...entry,
    ...contentKeyEnvelopeFixture("Blob", "owner-repair"),
  }));
  await db.transaction((tx) =>
    rewrapDocumentBlobContentKeyInTransaction(
      {
        documentId: bound.id,
        rewrap: { blobId, contentKeyEpoch: 1, targets: ownTargets },
      },
      tx,
    ),
  );
  const repaired = await getLatestBlobContentKeyBundle(blobId, db);
  expect<unknown>(
    repaired?.targets.filter((entry) => entry.documentId === bound.id),
  ).toEqual(ownTargets);
  expect<unknown>(
    repaired?.targets.filter((entry) => entry.documentId === target.id),
  ).toEqual(rebind.request.contentKeyBundle.targets);
});
