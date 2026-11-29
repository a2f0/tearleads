import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import type { DocumentCreateResponse } from "@tearleads/validators/response";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containerRekey";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import { buildDocumentLinkRequest } from "../../../test/helpers/documentLinkMutation";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocumentRequest,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { requireAuth } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { createDocumentMutationsRoute } from "./mutations";

test("document create and link routes publish container.rekey hints for inline containerRekeys", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);

  const published: PublishedRealtimeEvent[] = [];
  const runtime = createServiceTestRuntime();
  const route = createDocumentMutationsRoute({
    publish: async (event) => {
      published.push(event);
    },
    requireAuth,
    runtime,
  });

  // 1. POST /documents with inline containerRekeys publishes container.rekey.
  const rekey1 = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const rekey1Root = {
    ...rekey1.container,
    bundle: rekey1.container.bundle as unknown as typeof root.bundle,
    principalPolicies: root.principalPolicies,
  };
  const createReq = await createDocumentRequest({
    owner,
    root: rekey1Root,
  });
  const createRes = await route.request("/documents", {
    body: JSON.stringify({
      ...createReq,
      containerRekeys: [rekey1.request],
    }),
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(createRes.status).toBe(200);
  const createdDocument = withDocumentMutationArtifacts(
    createReq,
    (await createRes.json()) as DocumentCreateResponse,
  );
  expect(published).toContainEqual(
    expect.objectContaining({
      containerId: root.kekState.containerId,
      eventType: "container.rekey",
      type: "container_mutation_created",
    }),
  );

  // 2. POST /documents/:id/link with inline containerRekeys publishes container.rekey.
  const child = await createChildContainer({
    parent: rekey1Root,
    signer: owner,
  });
  const sibling = await createChildContainer({
    parent: rekey1Root,
    signer: owner,
  });
  const siblingBundle = await accessManifestFromContainerResponse(sibling);
  const siblingKek = await kekStateFromContainerResponse(sibling);
  const siblingRekey = await buildRekeyRequest({
    parentKekState: rekey1Root.kekState,
    previous: siblingBundle,
    previousContainerPath: [rekey1Root.bundle, siblingBundle],
    previousKekState: siblingKek,
    signer: owner,
  });
  const linkReq = await buildDocumentLinkRequest({
    authorizingContainerPath: [rekey1Root.bundle],
    child,
    createdDocument,
    owner,
    root: rekey1Root,
  });
  published.length = 0;
  const linkRes = await route.request(`/documents/${createdDocument.id}/link`, {
    body: JSON.stringify({
      ...linkReq,
      containerRekeys: [siblingRekey],
    }),
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(linkRes.status).toBe(200);
  expect(published).toContainEqual(
    expect.objectContaining({
      containerId: sibling.containerId,
      eventType: "container.rekey",
      type: "container_mutation_created",
    }),
  );
});
