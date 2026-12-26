import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  DOCUMENT_MUTATION_ERROR_CODES,
  isDocumentLinkSetMutationResponse,
} from "@tearleads/validators/response";
import {
  buildDetach,
  detachForTest,
} from "../../../test/helpers/blobAttachmentKit";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  rootDocumentWithChild,
} from "../../../test/helpers/documentLinkMutation";
import { bindDocumentBlobWithChildRewrap } from "../../../test/helpers/documents/blobRewrapFixtures";
import { postDocumentRouteJson } from "../../../test/helpers/documents/routeFixtures";
import { kekStateFromContainerResponse } from "../../../test/helpers/keyingWriterProjectionKit";
import { getCurrentAccessManifestHead } from "../../access/read/accessManifestStore";

// A move's unlink leg re-cites the envelopes its link leg committed instead of
// listing the attachments again (client-sdk `reuseCommittedBlobRewraps`), and
// a leg whose local view holds no attachment cites none without listing. The
// API is what keeps that safe: rewraps that no longer match the active
// attachment set are refused with a coded 409, and a re-cited content-key
// epoch that moved with an uncoded one; the client answers either by listing
// and retrying once.
async function linkedDocumentWithAttachment() {
  const {
    child,
    createdDocument: document,
    owner,
    root,
  } = await rootDocumentWithChild();
  const childKek = await kekStateFromContainerResponse(child);
  const { binding, blobId, rewrap, rootTarget } =
    await bindDocumentBlobWithChildRewrap({
      child,
      childKek,
      document,
      owner,
      root,
      wrapSeed: "reuse-child-wrap",
    });
  const post = (operation: "link" | "unlink", request: unknown) =>
    postDocumentRouteJson(owner.token, document.id, operation, request);

  // The link leg: what the client records as committed.
  const linkRequest = await buildDocumentLinkRequest({
    child,
    createdDocument: document,
    owner,
    root,
    blobRewraps: [rewrap],
  });
  const linked = await post("link", linkRequest);
  expect(linked.status).toBe(200);
  if (!isDocumentLinkSetMutationResponse(linked.body))
    throw new Error("Expected linked document");
  const linkedDocument = withDocumentMutationArtifacts(
    linkRequest,
    linked.body,
  );
  // The unlink leg keeps the root and re-cites the root envelope it committed.
  const unlinkReusing = (contentKeyEpoch = 1) =>
    buildDocumentUnlinkRequest({
      child,
      linkedDocument,
      owner,
      root,
      blobRewraps: [{ blobId, contentKeyEpoch, targets: [rootTarget] }],
    });
  return {
    binding,
    blobId,
    child,
    document: { ...document, ...linkedDocument },
    linkedDocument,
    owner,
    post,
    root,
    unlinkReusing,
  };
}

test("an unlink re-citing the link leg's envelopes commits", async () => {
  const fixture = await linkedDocumentWithAttachment();
  const unlinked = await fixture.post("unlink", await fixture.unlinkReusing());
  expect(unlinked.status).toBe(200);
}, 30_000);

test("a re-cited rewrap is refused, coded, after a detach between legs", async () => {
  const fixture = await linkedDocumentWithAttachment();
  await detachForTest({
    binding: fixture.binding,
    blobId: fixture.blobId,
    owner: fixture.owner,
    request: await buildDetach({
      binding: fixture.binding,
      document: fixture.document,
      owner: fixture.owner,
      root: fixture.root,
    }),
  });
  const refused = await fixture.post("unlink", await fixture.unlinkReusing());
  expect(refused).toEqual({
    body: {
      code: DOCUMENT_MUTATION_ERROR_CODES.linkAttachmentsChanged,
      error:
        "Document attachments changed; retry the link with current blob keys",
    },
    status: 409,
  });
}, 30_000);

test("rewraps that omit an active binding are refused, coded, without a commit", async () => {
  const fixture = await linkedDocumentWithAttachment();
  const unlink = await buildDocumentUnlinkRequest({
    child: fixture.child,
    linkedDocument: fixture.linkedDocument,
    owner: fixture.owner,
    root: fixture.root,
    blobRewraps: [],
  });
  const refused = await fixture.post("unlink", unlink);
  expect(refused).toEqual({
    body: {
      code: DOCUMENT_MUTATION_ERROR_CODES.linkAttachmentsChanged,
      error:
        "Document attachments changed; retry the link with current blob keys",
    },
    status: 409,
  });
  expect(
    (await getCurrentAccessManifestHead("document", fixture.document.id, db))
      ?.manifestHash,
  ).toBe(fixture.linkedDocument.manifestHash);
  // Listing and citing the active binding then commits.
  expect(
    (await fixture.post("unlink", await fixture.unlinkReusing())).status,
  ).toBe(200);
}, 30_000);

test("a re-cited rewrap naming another content-key epoch is refused, uncoded", async () => {
  const fixture = await linkedDocumentWithAttachment();
  const refused = await fixture.post("unlink", await fixture.unlinkReusing(2));
  expect(refused).toEqual({
    body: { error: "Blob content key epoch changed" },
    status: 409,
  });
}, 30_000);
