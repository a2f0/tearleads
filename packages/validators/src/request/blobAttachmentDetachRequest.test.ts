import { expect, test } from "bun:test";
import { isBlobAttachmentDetachRequest } from "./index";
import {
  createContainerMutationRequest,
  DEFAULT_CONTAINER_MANIFEST_REF,
  expectDocumentVersionVectorRules,
  expectProcessedCursorRules,
  expectRejectedMutations,
} from "./requestTestFixtures";

const validRequest = {
  authorizingContainerPathRefs: [[DEFAULT_CONTAINER_MANIFEST_REF]],
  body: { eventType: "attachment.detach" },
  containerRekeys: [createContainerMutationRequest()],
  documentVersionVector: "document-version-vector",
  event: { eventType: "attachment.detach" },
};

test("isBlobAttachmentDetachRequest", () => {
  expect(isBlobAttachmentDetachRequest(validRequest)).toBe(true);
  expectRejectedMutations(isBlobAttachmentDetachRequest, validRequest, [
    { authorizingContainerPathRefs: [DEFAULT_CONTAINER_MANIFEST_REF] },
    { containerRekeys: [{ event: { eventType: "container.rekey" } }] },
  ]);
});

test("a detach names the document version it read the slot removed at", () => {
  expectDocumentVersionVectorRules(isBlobAttachmentDetachRequest, validRequest);
});

test("a detach may carry the processed cursor its version holds", () => {
  expectProcessedCursorRules(isBlobAttachmentDetachRequest, validRequest);
});
