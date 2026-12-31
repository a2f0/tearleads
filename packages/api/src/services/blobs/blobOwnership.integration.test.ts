import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { attachmentBindings, blobs } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { documentWithRoot } from "../../../test/helpers/blobs/attachmentDocumentVersionKit";
import { createStagedBindScenario } from "../../../test/helpers/blobs/bindTestFixtures";
import {
  bindForTest,
  buildBind,
  buildDetach,
  detachForTest,
} from "../../../test/helpers/blobs/blobAttachmentKit";

test("a cross-organization bind cannot revive a dereferenced blob", async () => {
  const source = await createStagedBindScenario();
  const { blobId } = source;
  await bindForTest({
    blobId,
    owner: source.owner,
    request: source.request,
  });
  await detachForTest({
    binding: source.binding,
    blobId,
    owner: source.owner,
    request: await buildDetach({
      binding: source.binding,
      document: source.document,
      owner: source.owner,
      root: source.root,
    }),
  });
  const [before] = await db
    .select({ dereferencedAt: blobs.dereferencedAt })
    .from(blobs)
    .where(eq(blobs.id, blobId));
  expect(before?.dereferencedAt).toBeInstanceOf(Date);

  const target = await documentWithRoot();
  const targetBind = await buildBind({
    blobId,
    document: target.document,
    owner: target.owner,
    root: target.root,
  });
  const unknownBind = await buildBind({
    blobId: crypto.randomUUID(),
    document: target.document,
    owner: target.owner,
    root: target.root,
  });
  const withUnknownTarget = (
    request: typeof targetBind.request,
  ): typeof targetBind.request => ({
    ...request,
    contentKeyBundle: {
      ...request.contentKeyBundle,
      targets: request.contentKeyBundle.targets.map((entry) => ({
        ...entry,
        containerId: crypto.randomUUID(),
      })),
    },
  });
  await expect(
    bindForTest({
      blobId,
      owner: target.owner,
      request: withUnknownTarget(targetBind.request),
    }),
  ).rejects.toMatchObject({
    message: "Blob content-key target heads are stale",
    status: 409,
  });
  await expect(
    bindForTest({
      blobId: unknownBind.binding.blobId,
      owner: target.owner,
      request: withUnknownTarget(unknownBind.request),
    }),
  ).rejects.toMatchObject({
    message: "Blob content-key target heads are stale",
    status: 409,
  });
  await expect(
    bindForTest({
      blobId,
      owner: target.owner,
      request: targetBind.request,
    }),
  ).rejects.toMatchObject({ message: "Blob not found", status: 404 });

  const [after] = await db
    .select({ dereferencedAt: blobs.dereferencedAt })
    .from(blobs)
    .where(eq(blobs.id, blobId));
  const targetBindings = await db
    .select({ id: attachmentBindings.id })
    .from(attachmentBindings)
    .where(eq(attachmentBindings.documentId, target.document.id));
  expect(after?.dereferencedAt?.getTime()).toBe(
    before?.dereferencedAt?.getTime(),
  );
  expect(targetBindings).toEqual([]);
});
