import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { CONTAINER_UNAVAILABLE_ERROR_CODE } from "@tearleads/validators/response";
import {
  postContainerDelete,
  signContainerDelete,
} from "../../../test/helpers/containers/containerDelete";
import { DOCUMENT_CONCURRENCY_TIMEOUT_MS } from "../../../test/helpers/documents/concurrencyFixtures";
import { postDocumentCreate } from "../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  createDocumentRequest,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { queueBehindAccessManifestHead } from "../../../test/helpers/postgresConcurrency";

for (const first of ["create", "delete"] as const) {
  test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
    `container deletion and document creation serialize when ${first} starts first`,
    async () => {
      const { owner, root } = await registeredRoot();
      const child = await createChildContainer({ parent: root, signer: owner });
      const request = await createDocumentRequest({
        owner,
        documentId: crypto.randomUUID(),
        root: {
          ...root,
          bundle: child.accessManifest,
          kekState: await kekStateFromContainerResponse(child),
        },
        containerPath: [root.bundle, child.accessManifest],
      });
      const deletion = await signContainerDelete(child.containerId, owner);
      const operations = {
        create: () => postDocumentCreate(owner.token, request),
        delete: () => postContainerDelete(child.containerId, owner, deletion),
      };
      const responses = await queueBehindAccessManifestHead({
        objectId: child.containerId,
        objectKind: "container",
        requests: [
          operations[first],
          operations[first === "create" ? "delete" : "create"],
        ],
      });
      expect(responses.map((response) => response.status)).toEqual([200, 409]);
      expect(await responses[1]?.json()).toEqual(
        first === "create"
          ? { error: "Container has linked documents" }
          : {
              code: CONTAINER_UNAVAILABLE_ERROR_CODE,
              error: "targetContainerPathRefs[1] container unavailable",
            },
      );
    },
    DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  );
}
