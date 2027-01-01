import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { attachmentBindings } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  documentWithRoot,
  stagedBind,
} from "../../../test/helpers/blobs/attachmentDocumentVersionKit";
import {
  bindForTest,
  buildBind,
  buildDetach,
  detachForTest,
  stageBlob,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizations/organizationBilling";

test("an attachment is neither bound nor detached while its organization cannot sync", async () => {
  const fixture = await documentWithRoot();
  const { owner } = fixture;
  const bound = await stagedBind(fixture);
  await bindForTest({
    blobId: bound.binding.blobId,
    owner,
    request: bound.request,
  });
  const blobId = crypto.randomUUID();
  const refusedBind = await buildBind({
    ...fixture,
    blobId,
    slotId: "second",
    stagedBlob: await stageBlob(owner, blobId),
  });
  const detach = await buildDetach({ ...fixture, binding: bound.binding });
  const readBindings = () =>
    db
      .select()
      .from(attachmentBindings)
      .where(eq(attachmentBindings.documentId, fixture.document.id));
  const before = await readBindings();
  const { organizationId } = fixture.root.bundle.state as {
    readonly organizationId: string;
  };
  await setTestOrganizationBillingLocal(organizationId);

  const refusal = { organizationId, reason: "billing_inactive", status: 402 };
  await expect(
    bindForTest({
      blobId,
      owner,
      request: refusedBind.request,
    }),
  ).rejects.toMatchObject(refusal);
  await expect(
    detachForTest({
      binding: bound.binding,
      blobId: bound.binding.blobId,
      owner,
      request: detach,
    }),
  ).rejects.toMatchObject(refusal);
  expect(await readBindings()).toEqual(before);
});
