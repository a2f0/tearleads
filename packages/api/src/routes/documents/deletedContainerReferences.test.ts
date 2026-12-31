import { expect, test } from "bun:test";
import { CONTAINER_UNAVAILABLE_ERROR_CODE } from "@tearleads/validators/response";
import { deleteContainerAs } from "../../../test/helpers/containers/containerDelete";
import { buildChildCreateRequest } from "../../../test/helpers/containers/containerMutationArtifactKit";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { postChildContainerWithMetadataDocument } from "../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  createDocumentRequest,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";

test("document create rejects a retained manifest belonging to a deleted container", async () => {
  const { owner, root } = await registeredRoot();
  const child = await createChildContainer({ parent: root, signer: owner });
  const childRoot = {
    ...root,
    bundle: child.accessManifest,
    kekState: await kekStateFromContainerResponse(child),
  };
  const request = await createDocumentRequest({
    containerPath: [root.bundle, child.accessManifest],
    documentId: crypto.randomUUID(),
    owner,
    root: childRoot,
  });
  const childRequest = await buildChildCreateRequest({
    parentPath: [root.bundle],
    root: childRoot,
    signer: owner,
  });
  const deleted = await deleteContainerAs(child.containerId, owner);
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  const created = await postJson({
    path: "/documents",
    request,
    token: owner.token,
  });
  expect(created.status, await created.clone().text()).toBe(409);
  expect(await created.json()).toEqual({
    code: CONTAINER_UNAVAILABLE_ERROR_CODE,
    error: "targetContainerPathRefs[1] container unavailable",
  });
  const newChild = await postChildContainerWithMetadataDocument({
    container: childRequest,
    owner,
    parent: child.accessManifest,
    parentContainerPath: [root.bundle, child.accessManifest],
    root,
  });
  expect(newChild.status).toBe(409);
  expect(await newChild.json()).toEqual({
    code: CONTAINER_UNAVAILABLE_ERROR_CODE,
    error: "parentContainerPathRefs[1] container unavailable",
  });
});

test("document create rejects a malformed path ID before taking UUID locks", async () => {
  const { owner, root } = await registeredRoot();
  const request = await createDocumentRequest({ owner, root });
  const response = await postJson({
    path: "/documents",
    request: {
      ...request,
      targetContainerPathRefs: [
        { containerId: "not-a-uuid", manifestHash: root.bundle.manifestHash },
      ],
    },
    token: owner.token,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Document container id is invalid",
  });
});
