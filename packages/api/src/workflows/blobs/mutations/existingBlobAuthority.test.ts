import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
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
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  kekStateFromContainerResponse,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../../test/helpers/registerUser";
import { routeApp } from "../../../routeApp";

test("writing a destination does not authorize rebinding a private existing blob", async () => {
  const owner = createTestUser();
  const writer = createTestUser();
  for (const user of [owner, writer]) {
    await registerUser(user);
    await authenticate(user);
  }
  let root = await bootstrapRoot(owner);
  const created = await routeApp.request("/containers/with-metadata-document", {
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
  });
  expect(created.status).toBe(200);
  const createdBody = await created.json();
  invariant(
    isContainerCreateWithMetadataDocumentResponse(createdBody),
    "expected destination container",
  );
  const child = createdBody.container;
  const granted = await routeApp.request(
    `/containers/${child.containerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await buildContainerGrantRequest({
          previous: await accessManifestFromContainerResponse(child),
          previousKekState: await kekStateFromContainerResponse(child),
          previousContainerPath: [
            root.bundle,
            await accessManifestFromContainerResponse(child),
          ],
          parentKekState: root.kekState,
          recipient: writer,
          signer: owner,
          accessLevel: "write",
        }),
      ),
    },
  );
  expect(granted.status).toBe(200);
  const shared = await granted.json();
  invariant(isContainerMutationResponse(shared), "expected shared destination");
  root = await bootstrapRoot(owner);
  const victim = await createDocument({ owner, root });
  const blobId = crypto.randomUUID();
  const original = await buildBind({
    blobId,
    document: victim,
    owner,
    root,
    stagedBlob: await stageBlob(owner, blobId),
  });
  await bindForTest({ blobId, owner, request: original.request });
  const destination = {
    ...root,
    bundle: await accessManifestFromContainerResponse(shared),
    kekState: await kekStateFromContainerResponse(shared),
  };
  const containerPath = [root.bundle, destination.bundle];
  const target = await createDocument({
    owner: writer,
    root: destination,
    containerPath,
  });
  const attempted = await buildBind({
    blobId,
    document: target,
    owner: writer,
    root: destination,
    containerPath,
    contentKeyEpoch: 1,
  });
  // A request scoped to the destination still needs source read authority.
  await expect(
    bindForTest({ blobId, owner: writer, request: attempted.request }),
  ).rejects.toMatchObject({ status: 403 });
});
