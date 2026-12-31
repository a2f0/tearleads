import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  blobContentKeyTargets,
  documentContentKeyEpochs,
  documentContentKeyTargets,
} from "@tearleads/api-shared/schema";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { eq } from "drizzle-orm";
import {
  bindForTest,
  buildBind,
} from "../../../../test/helpers/blobs/blobAttachmentKit";
import { contentKeyEnvelopeFixture } from "../../../../test/helpers/contentKeyEnvelope";
import { stageAndBindDocumentBlob } from "../../../../test/helpers/documents/blobRewrapFixtures";
import {
  buildDocumentLinkRequest,
  rootDocumentWithChild,
} from "../../../../test/helpers/documents/documentLinkMutation";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import {
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";

// Greenfield writes validate every submitted envelope, including retained ones.
test("a retained blob wrap with extra metadata is rejected on relink", async () => {
  const {
    child,
    createdDocument: document,
    owner,
    root,
  } = await rootDocumentWithChild();
  const { blobId, rawTarget } = await stageAndBindDocumentBlob({
    document,
    owner,
    root,
  });

  const wrappingMetadata = {
    ...rawTarget.wrappingMetadata,
    unrecognized: "injected stored field",
  };
  await db
    .update(blobContentKeyTargets)
    .set({ wrappingMetadata })
    .where(eq(blobContentKeyTargets.bindingId, rawTarget.bindingId));

  // Exactly what a client reads back and hands to the link mutation.
  const retained = { ...rawTarget, wrappingMetadata };
  const childKek = await kekStateFromContainerResponse(child);
  const link = await buildDocumentLinkRequest({
    child,
    createdDocument: document,
    owner,
    root,
    blobRewraps: [
      {
        blobId,
        contentKeyEpoch: 1,
        targets: [
          retained,
          {
            ...retained,
            containerId: child.containerId,
            containerManifestHash: childKek.accessManifestHash,
            containerKeyEpochId: childKek.containerKeyEpochId,
            containerKeyEpoch: childKek.containerKeyEpoch,
            ...contentKeyEnvelopeFixture("Blob", "retained-child-wrap"),
          },
        ],
      },
    ],
  });
  const response = await postDocumentRoute(
    owner.token,
    document.id,
    "link",
    link,
  );
  const body = await response.text();
  expect({ status: response.status, body }).toMatchObject({ status: 400 });

  const rows = await db
    .select()
    .from(blobContentKeyTargets)
    .where(eq(blobContentKeyTargets.bindingId, rawTarget.bindingId));
  expect(
    rows.filter(
      (row) =>
        isPlainObject(row.wrappingMetadata) &&
        Reflect.get(row.wrappingMetadata, "unrecognized") ===
          "injected stored field",
    ),
  ).not.toHaveLength(0);
});

test("a retained document wrap with extra metadata is rejected on relink", async () => {
  const {
    child,
    createdDocument: document,
    owner,
    root,
  } = await rootDocumentWithChild();

  const retainedTarget = document.contentKeyBundle.targets[0];
  if (!retainedTarget) throw new Error("Expected a stored document target");
  const wrappingMetadata = {
    ...retainedTarget.wrappingMetadata,
    unrecognized: "injected stored field",
  };
  const [epoch] = await db
    .select({ id: documentContentKeyEpochs.id })
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, document.id));
  if (!epoch) throw new Error("Expected a stored content-key epoch");
  await db
    .update(documentContentKeyTargets)
    .set({ wrappingMetadata })
    .where(eq(documentContentKeyTargets.documentContentKeyEpochId, epoch.id));

  const link = await buildDocumentLinkRequest({
    child,
    // Exactly what the writer projection hands the client back.
    createdDocument: {
      ...document,
      contentKeyBundle: {
        ...document.contentKeyBundle,
        targets: document.contentKeyBundle.targets.map((target) =>
          target.containerId === retainedTarget.containerId
            ? { ...target, wrappingMetadata }
            : target,
        ),
      },
    },
    owner,
    root,
  });

  const response = await postDocumentRoute(
    owner.token,
    document.id,
    "link",
    link,
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Invalid request" });
});

test("a shared bind refuses another document's stored envelope", async () => {
  const { owner, root } = await registeredRoot();
  const first = await createDocument({ owner, root });
  const second = await createDocument({ owner, root });
  const { blobId, rawTarget: firstTarget } = await stageAndBindDocumentBlob({
    document: first,
    owner,
    root,
  });

  const shared = await buildBind({ blobId, document: second, owner, root });
  await expect(
    bindForTest({
      blobId,
      owner,
      request: {
        ...shared.request,
        contentKeyBundle: {
          ...shared.request.contentKeyBundle,
          targets: [...shared.request.contentKeyBundle.targets, firstTarget],
        },
      },
    }),
  ).rejects.toThrow("Blob content-key target heads are stale");

  const rows = await db
    .select()
    .from(blobContentKeyTargets)
    .where(eq(blobContentKeyTargets.documentId, first.id));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.wrappedKey).toBe(firstTarget.wrappedKey);
});
