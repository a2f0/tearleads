import { expect, test } from "bun:test";
import {
  db,
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { documents, documentUpdates } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  seedTouchCounts,
  traceDocumentCreate,
  unseededTouchCount,
} from "../../../../test/helpers/documentCreateTouchFixture";
import { createPlannedMetadataDocumentSeed } from "../../../../test/helpers/documents/createDocumentFixtures";
import {
  countDatabaseStatements,
  listStoredDocumentUpdateIds,
} from "../../../../test/helpers/documents/routeFixtures";
import { registeredRoot } from "../../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../../test/helpers/registerUser";
import { runCreateContainerWithMetadataDocumentWorkflow } from "../../../workflows/containers/mutations/createContainerWithMetadataDocument";

// Counts only real driver statements, never fixture readback queries.
test.each([false, true])(
  "metadata create preserves projection and one final touch (seed=%s)",
  async (seeded) => {
    const { owner, root } = await registeredRoot();
    const { container, containerId, document, metadataDocument, seed } =
      await createPlannedMetadataDocumentSeed({ owner, root });
    const { result: counted, queries } = await traceDocumentCreate(() =>
      countDatabaseStatements(() =>
        runCreateContainerWithMetadataDocumentWorkflow(db, {
          fingerprint: owner.fingerprint,
          userId: owner.userId,
          request: {
            container,
            metadataDocument,
            ...(seeded
              ? {
                  initialMetadataSync: {
                    outgoingUpdates: seed.request.outgoingUpdates,
                  },
                }
              : {}),
          },
        }),
      ),
    );
    const { result, statements } = counted;
    expect(result.response.container.containerId).toBe(containerId);
    expect(result.response.metadataDocument.id).toBe(document.id);
    expect(result.response.metadataDocument.manifestHash).toBe(
      metadataDocument.expectedManifestHash,
    );
    expect(
      result.response.metadataDocument.initialSync?.acceptedOutgoingUpdateIds,
    ).toEqual(seeded ? [seed.id] : undefined);
    expect(await listStoredDocumentUpdateIds(document.id)).toEqual(
      seeded ? [seed.id] : [],
    );
    console.info(
      "create-metadata-twin",
      JSON.stringify({ seeded, statements }),
    );
    if (seeded) {
      expect(await seedTouchCounts(queries, [document.id])).toEqual([1]);
      // A new document has no committed peers to read. Measured on PGlite:
      // 60 / 54 (seeded / not) while the container and its metadata document
      // each read their stored manifest back for the verification marker;
      // 58 / 52 while the metadata document's create re-read its stored
      // head, its absent latest epoch, and the bundle targets it inserted;
      // 55 / 49 while the container create loaded its parent row again.
      expect(statements).toBeLessThanOrEqual(
        54 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
      );
    } else {
      expect(await unseededTouchCount(queries, document.id)).toBe(1);
      expect(statements).toBeLessThanOrEqual(
        48 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
      );
    }
  },
  30_000,
);

test("provisioning seeds reuse each newly created document's locked paths", async () => {
  const owner = createTestUser();
  const counter = { statements: 0 };
  await withDatabaseStatementCounter(counter, () => registerUser(owner));
  const rows = await db
    .select({ documentId: documents.id, updateId: documentUpdates.id })
    .from(documents)
    .leftJoin(documentUpdates, eq(documentUpdates.documentId, documents.id))
    .where(eq(documents.createdByFingerprint, owner.fingerprint));
  expect(rows.length).toBe(2);
  expect(rows.every((row) => row.updateId !== null)).toBe(true);
  expect(new Set(rows.map((row) => row.documentId)).size).toBe(rows.length);
  console.info(
    "locked-head-provisioned-seeds",
    JSON.stringify({ statements: counter.statements, documents: rows.length }),
  );
  // Measured on PGlite. 174 while each stored manifest was read back by hash
  // for its verification marker, 170 while a principal state insert forgot
  // every locked principal's current state, 163 while the founder's
  // identity row was read once per policy check, and 156 while each seeded
  // document's create re-read its stored head, its absent latest epoch, and
  // the bundle targets it had inserted, and 150 while the two built-in
  // groups were inserted one statement each. That left 149; registration then
  // gained one statement for the root signing-key claim lock (#3503), three
  // for the atomic genesis user-device state (#3580: device key claim lock,
  // `user_device_states` insert, and `user_devices` insert), four for the
  // founding read-model snapshot (#3424: directory, grants, group catalog, and
  // group memberships, reusing the already-verified org head), and one for the
  // required `user_root_identity_pops` insert (#3771).
  expect(counter.statements).toBeLessThanOrEqual(
    158 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
}, 30_000);
