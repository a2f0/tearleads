import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  bindForTest,
  buildBind,
} from "../../../../test/helpers/blobs/blobAttachmentKit";
import {
  buildChildBlobWrapTarget,
  stageAndBindDocumentBlob,
} from "../../../../test/helpers/documents/blobRewrapFixtures";
import { buildDocumentLinkRequest } from "../../../../test/helpers/documents/documentLinkMutation";
import { postDocumentRouteJson } from "../../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { getLatestBlobContentKeyBundle } from "../../../access/read/blobContentKeyStore";

test("linking one document preserves another document's wraps for their shared blob", async () => {
  const { owner, root } = await registeredRoot();
  const child = await createChildContainer({ parent: root, signer: owner });
  const first = await createDocument({ owner, root });
  const second = await createDocument({ owner, root });
  const { blobId, rootTarget: target } = await stageAndBindDocumentBlob({
    document: first,
    owner,
    root,
  });
  const shared = await buildBind({
    blobId,
    document: second,
    owner,
    root,
  });
  await bindForTest({ blobId, owner, request: shared.request });
  const before = await getLatestBlobContentKeyBundle(blobId, db);
  if (!before) throw new Error("Expected shared blob wraps");
  const childKek = await kekStateFromContainerResponse(child);
  const childTarget = buildChildBlobWrapTarget({
    baseTarget: target,
    child,
    childKek,
    wrapSeed: "first-document-child-wrap",
  });
  const link = await buildDocumentLinkRequest({
    child,
    createdDocument: first,
    owner,
    root,
    blobRewraps: [
      {
        blobId,
        contentKeyEpoch: 1,
        targets: [target, childTarget],
      },
    ],
  });
  const linked = await postDocumentRouteJson(
    owner.token,
    first.id,
    "link",
    link,
  );
  expect(linked).toMatchObject({ status: 200 });
  const after = await getLatestBlobContentKeyBundle(blobId, db);
  expect(
    before.targets.filter((wrap) => wrap.documentId === second.id),
  ).toHaveLength(1);
  expect(
    after?.targets.filter((wrap) => wrap.documentId === second.id),
  ).toEqual(before.targets.filter((wrap) => wrap.documentId === second.id));
  expect(
    after?.targets.filter((wrap) => wrap.documentId === first.id),
  ).toHaveLength(2);
});
