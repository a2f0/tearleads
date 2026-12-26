import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { blobContentKeyTargets } from "@tearleads/api-shared/schema";
import {
  normalizeDocumentAccessEventBody,
  readKeyingCanonicalJson,
} from "@tearleads/crypto";
import { isDocumentLinkSetMutationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  rootDocumentWithChild,
} from "../../../test/helpers/documentLinkMutation";
import { bindDocumentBlobWithChildRewrap } from "../../../test/helpers/documents/blobRewrapFixtures";
import { postDocumentRoute } from "../../../test/helpers/documents/routeFixtures";
import { kekStateFromContainerResponse } from "../../../test/helpers/keyingWriterProjectionKit";
import { getCurrentAccessManifestHead } from "../../access/read/accessManifestStore";

test("link and unlink atomically cover active blob bindings and retain prior wraps", async () => {
  const {
    child,
    createdDocument: document,
    owner,
    root,
  } = await rootDocumentWithChild();
  const childKek = await kekStateFromContainerResponse(child);
  const {
    blobId,
    rewrap,
    rootTarget: target,
  } = await bindDocumentBlobWithChildRewrap({
    child,
    childKek,
    document,
    owner,
    root,
    wrapSeed: "new-child-wrap",
  });
  const post = (operation: "link" | "unlink", request: unknown) =>
    postDocumentRoute(owner.token, document.id, operation, request);

  const missing = await buildDocumentLinkRequest({
    child,
    createdDocument: document,
    owner,
    root,
  });
  expect((await post("link", missing)).status).toBe(409);
  expect(
    (await getCurrentAccessManifestHead("document", document.id, db))
      ?.manifestHash,
  ).toBe(document.manifestHash);

  const blobRewraps = [rewrap];
  const link = await buildDocumentLinkRequest({
    child,
    createdDocument: document,
    owner,
    root,
    blobRewraps,
  });
  const tampered = structuredClone(link);
  Reflect.set(tampered, "body", {
    ...normalizeDocumentAccessEventBody(
      readKeyingCanonicalJson(link.body, "link body"),
    ),
    blobRewraps: [],
  });
  expect((await post("link", tampered)).status).not.toBe(200);
  // The rewrap path is the third site gated by the submission envelope check.
  // Built from the valid rewrap set so it clears the coverage checks and is
  // signed over the malformed material, reaching envelope validation itself.
  const malformedRewrap = await buildDocumentLinkRequest({
    child,
    createdDocument: document,
    owner,
    root,
    blobRewraps: blobRewraps.map((entry) => ({
      ...entry,
      targets: entry.targets.map((rewrapTarget, index) =>
        index === 0 ? { ...rewrapTarget, wrappedKey: "AA==" } : rewrapTarget,
      ),
    })),
  });
  const malformedResponse = await post("link", malformedRewrap);
  const malformedBody = await malformedResponse.text();
  expect({
    status: malformedResponse.status,
    body: malformedBody,
  }).toMatchObject({ status: 400 });
  expect(malformedBody).toContain(
    "Blob content-key target wrapped key has an invalid encoded length",
  );
  expect(
    (await getCurrentAccessManifestHead("document", document.id, db))
      ?.manifestHash,
  ).toBe(document.manifestHash);

  const wrappedKeysForBinding = async () =>
    (
      await db
        .select({ wrappedKey: blobContentKeyTargets.wrappedKey })
        .from(blobContentKeyTargets)
        .where(eq(blobContentKeyTargets.bindingId, target.bindingId))
    ).map((row) => row.wrappedKey);
  const newChildWrapKey = contentKeyEnvelopeFixture(
    "Blob",
    "new-child-wrap",
  ).wrappedKey;

  const response = await post("link", link);
  const linked = await response.json();
  expect({ status: response.status, body: linked }).toMatchObject({
    status: 200,
  });
  if (!isDocumentLinkSetMutationResponse(linked))
    throw new Error("Expected linked document");
  const wrapsAfterLink = await wrappedKeysForBinding();
  expect(wrapsAfterLink).toContain(newChildWrapKey);
  expect(
    wrapsAfterLink.filter((wrappedKey) => wrappedKey === target.wrappedKey),
  ).toHaveLength(2);
  const unlink = await buildDocumentUnlinkRequest({
    child,
    linkedDocument: withDocumentMutationArtifacts(link, linked),
    owner,
    root,
    blobRewraps: [{ blobId, contentKeyEpoch: 1, targets: [target] }],
  });
  const unlinked = await post("unlink", unlink);
  const unlinkedBody = await unlinked.json();
  expect({ status: unlinked.status, body: unlinkedBody }).toMatchObject({
    status: 200,
  });
  if (!isDocumentLinkSetMutationResponse(unlinkedBody))
    throw new Error("Expected unlinked document");
  const wrapsAfterUnlink = await wrappedKeysForBinding();
  expect(wrapsAfterUnlink).toContain(newChildWrapKey);
  expect(wrapsAfterUnlink).toContain(target.wrappedKey);
  const unlinkedDoc = withDocumentMutationArtifacts(unlink, {
    ...unlinkedBody,
    createdAt: document.createdAt,
  });
  const withReplacedWrap = (containerId: string, wrapSeed: string) =>
    blobRewraps.map((entry) => ({
      ...entry,
      targets: entry.targets.map((envelope) =>
        envelope.containerId === containerId
          ? {
              ...envelope,
              wrappedKey: contentKeyEnvelopeFixture("Blob", wrapSeed)
                .wrappedKey,
            }
          : envelope,
      ),
    }));
  const conflicting = await buildDocumentLinkRequest({
    child,
    createdDocument: unlinkedDoc,
    owner,
    root,
    blobRewraps: withReplacedWrap(
      target.containerId,
      "conflicting-active-root-wrap",
    ),
  });
  const refused = await post("link", conflicting);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({
    error: "Blob content-key bundle conflict",
  });
  expect(
    (await getCurrentAccessManifestHead("document", document.id, db))
      ?.manifestHash,
  ).toBe(unlinkedBody.manifestHash);
  const relink = await buildDocumentLinkRequest({
    child,
    createdDocument: unlinkedDoc,
    owner,
    root,
    blobRewraps: withReplacedWrap(child.containerId, "fresh-child-wrap"),
  });
  const relinked = await post("link", relink);
  expect({
    status: relinked.status,
    body: await relinked.json(),
  }).toMatchObject({
    status: 200,
  });
  const wrapsAfterRelink = await wrappedKeysForBinding();
  expect(wrapsAfterRelink).not.toContain(
    contentKeyEnvelopeFixture("Blob", "fresh-child-wrap").wrappedKey,
  );
  expect(wrapsAfterRelink).toContain(newChildWrapKey);
});
