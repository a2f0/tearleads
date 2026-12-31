import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { CONTAINER_UNAVAILABLE_ERROR_CODE } from "@tearleads/validators/response";
import {
  postContainerDelete,
  signContainerDelete,
} from "../../../../test/helpers/containers/containerDelete";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  queueContendersBehindHead,
} from "../../../../test/helpers/documents/concurrencyFixtures";
import {
  buildDocumentLinkRequest,
  rootDocumentWithChild,
} from "../../../../test/helpers/documents/documentLinkMutation";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "../../../../test/helpers/servedWriterProjection";
import { listDocumentsCurrentlyLinkedToContainers } from "../../../access/read/currentDocumentLinks";

// #2278 M9: the link-set writer shares the destination's container head lock
// with the delete's exclusive lock, so the two serialize and the loser sees
// the winner's committed state — never a link row pointing at a deleted
// container, and never a deleted container that still has a linked document.
for (const first of ["link", "delete"] as const) {
  test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
    `container deletion and document link-set serialize when ${first} starts first`,
    async () => {
      const {
        child,
        createdDocument: created,
        owner,
        root,
      } = await rootDocumentWithChild();
      const linkRequest = await buildDocumentLinkRequest({
        child,
        createdDocument: created,
        owner,
        root,
      });
      const deletion = await signContainerDelete(child.containerId, owner);
      const operations = {
        link: () =>
          postDocumentRoute(owner.token, created.id, "link", linkRequest),
        delete: () => postContainerDelete(child.containerId, owner, deletion),
      };
      // Both writers also take the organization read-model head FOR UPDATE
      // before the container head, so the second contender queues there behind
      // the first (which is parked on the held container head).
      const responses = await queueContendersBehindHead({
        contenders: [
          operations[first],
          operations[first === "link" ? "delete" : "link"],
        ],
        objectId: child.containerId,
        objectKind: "container",
        secondQueryFragment: "organization_read_model_heads",
      });
      expect(responses.map((response) => response.status)).toEqual([200, 409]);
      expect(await responses[1]?.json()).toEqual(
        first === "link"
          ? { error: "Container has linked documents" }
          : {
              code: CONTAINER_UNAVAILABLE_ERROR_CODE,
              error: "targetContainerPathRefs[1] container unavailable",
            },
      );

      // The loser left nothing behind: a link row for `created.id` exists
      // alongside the child's own metadata document when the link won (and
      // nothing remains when the container delete won).
      const childMetadataDocumentId = (
        child.accessManifest.state as { readonly metadataDocumentId: string }
      ).metadataDocumentId;
      expect(
        (
          await listDocumentsCurrentlyLinkedToContainers(
            [child.containerId],
            db,
          )
        ).sort(),
      ).toEqual(
        first === "link" ? [childMetadataDocumentId, created.id].sort() : [],
      );

      // Either way the document stays readable through its current heads.
      const projection = await queryDocumentWriterProjectionRequest(
        created.id,
        owner.token,
      );
      expect(projection.status, await projection.clone().text()).toBe(200);
      decodeServedDocumentProjection(await projection.json());
    },
    DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  );
}
