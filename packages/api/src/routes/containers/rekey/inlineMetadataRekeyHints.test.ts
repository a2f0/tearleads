import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
} from "../../../../test/helpers/containers/containerCreateRequests";
import { buildRekeyRequest } from "../../../../test/helpers/containers/containerMutationRotations";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../../test/helpers/serviceRuntime";
import { requireAuth } from "../../../middleware/session";
import type { PublishedRealtimeEvent } from "../../../realtime/publishedRealtimeEvents";
import { createContainerMutationsRoute } from "../mutations";

test("POST /containers/with-metadata-document publishes inline metadata container.rekey before container.create", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);
  const sibling = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const siblingBundle = await accessManifestFromContainerResponse(sibling);
  const siblingKek = await kekStateFromContainerResponse(sibling);
  const siblingRekey = await buildRekeyRequest({
    parentKekState: root.kekState,
    previous: siblingBundle,
    previousContainerPath: [root.bundle, siblingBundle],
    previousKekState: siblingKek,
    signer: owner,
  });

  const containerId = crypto.randomUUID();
  const containerRequest = await buildCreateRequest({
    containerId,
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const metadataDocumentRequest = await buildMetadataDocumentCreateRequest({
    containerId,
    containerRequest,
    parent: root.bundle,
    signer: owner,
  });

  const published: PublishedRealtimeEvent[] = [];
  const route = createContainerMutationsRoute({
    publish: async (event) => {
      published.push(event);
    },
    requireAuth,
    runtime: createServiceTestRuntime(),
  });

  const response = await route.request("/containers/with-metadata-document", {
    body: JSON.stringify({
      container: containerRequest,
      metadataDocument: {
        ...metadataDocumentRequest,
        containerRekeys: [siblingRekey],
      },
    }),
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(response.status).toBe(200);

  const rekeyIndex = published.findIndex(
    (event) =>
      event.type === "container_mutation_created" &&
      event.eventType === "container.rekey" &&
      event.containerId === sibling.containerId,
  );
  const createIndex = published.findIndex(
    (event) =>
      event.type === "container_mutation_created" &&
      event.eventType === "container.create" &&
      event.containerId === containerId,
  );
  expect(rekeyIndex).toBeGreaterThanOrEqual(0);
  expect(createIndex).toBeGreaterThan(rekeyIndex);
});
