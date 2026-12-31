import { expect, test } from "bun:test";
import { deleteContainerAs } from "../../../test/helpers/containers/containerDelete";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { postDocumentPurge } from "../../../test/helpers/documents/documentPurge";
import { postChildContainerWithMetadataDocument } from "../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  createDocumentRequest,
  registeredRoot,
  registeredRootDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";

test("a deleted container's metadata document ID cannot start a new document history", async () => {
  const { owner, root } = await registeredRoot();
  const child = await createChildContainer({ parent: root, signer: owner });
  const documentId = asVerifiedContainerManifest(child.accessManifest).state
    .metadataDocumentId;
  const deleted = await deleteContainerAs(child.containerId, owner);
  expect(deleted.status).toBe(200);
  const recreated = await postJson({
    path: "/documents",
    request: await createDocumentRequest({ documentId, owner, root }),
    token: owner.token,
  });
  expect(recreated.status).toBe(409);
  expect(await recreated.json()).toEqual({
    error: "Document ID belongs to a deleted container",
  });
  const newContainer = await postChildContainerWithMetadataDocument({
    metadataDocumentId: documentId,
    owner,
    root,
  });
  expect(newContainer.status).toBe(409);
  expect(await newContainer.json()).toEqual({
    error: "Container metadata document already exists",
  });
});

test("a purged document ID cannot become a new container's metadata document", async () => {
  const { created, owner, root } = await registeredRootDocument();
  const purged = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root,
  });
  expect(purged.status, await purged.clone().text()).toBe(200);

  const newContainer = await postChildContainerWithMetadataDocument({
    metadataDocumentId: created.id,
    owner,
    root,
  });
  expect(newContainer.status).toBe(409);
  expect(await newContainer.json()).toEqual({
    error: "Container metadata document was permanently purged",
  });
});
