import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { containerMetadataDocuments } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  postContainerDelete,
  signContainerDelete,
} from "../../../test/helpers/containers/containerDelete";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  queueContendersBehindLock,
} from "../../../test/helpers/documents/concurrencyFixtures";
import {
  expectDocumentRowAbsent,
  postDocumentCreate,
} from "../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  createDocumentRequest,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { lockDocumentLifecycleInTransaction } from "../../workflows/documents/mutations/documentLifecycleLock";

for (const first of ["create", "delete"] as const) {
  test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
    `metadata ID creation and retirement serialize when ${first} starts first`,
    async () => {
      const { owner, root } = await registeredRoot();
      const child = await createChildContainer({ parent: root, signer: owner });
      const documentId = asVerifiedContainerManifest(child.accessManifest).state
        .metadataDocumentId;
      // A separately writable path does not lock the container being retired.
      // Only the stable metadata-ID lifecycle lock orders these transactions.
      const request = await createDocumentRequest({ owner, root, documentId });
      const deletion = await signContainerDelete(child.containerId, owner);
      const operations = {
        create: () => postDocumentCreate(owner.token, request),
        delete: () => postContainerDelete(child.containerId, owner, deletion),
      };
      const responses = await queueContendersBehindLock({
        acquire: (tx) => lockDocumentLifecycleInTransaction(tx, documentId),
        contenders: [
          operations[first],
          operations[first === "create" ? "delete" : "create"],
        ],
        queryFragment: "pg_advisory_xact_lock",
      });
      expect(responses.map((response) => response.status)).toEqual(
        first === "create" ? [409, 200] : [200, 409],
      );
      expect(await responses[first === "create" ? 0 : 1]?.json()).toEqual({
        error:
          first === "create"
            ? "Container metadata document must link only to its owning container"
            : "Document ID belongs to a deleted container",
      });
      await expectDocumentRowAbsent(documentId);
      expect(
        await db
          .select()
          .from(containerMetadataDocuments)
          .where(eq(containerMetadataDocuments.documentId, documentId)),
      ).toHaveLength(1);
    },
    DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  );
}
