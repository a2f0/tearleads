import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifests } from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import { postDocumentPurge } from "../../../../test/helpers/documents/documentPurge";
import { getAuthedRoute } from "../../../../test/helpers/documents/routeFixtures";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../../test/helpers/registerUser";

test("purge proof rejects unauthorized callers before loading document history", async () => {
  const { created, owner, root } = await registeredRootDocument();
  const outsider = await registeredUser();
  const purgeResponse = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root,
  });
  expect(purgeResponse.status).toBe(200);

  await db
    .update(accessManifests)
    .set({ state: {} })
    .where(
      and(
        eq(accessManifests.objectKind, "document"),
        eq(accessManifests.objectId, created.id),
      ),
    );

  const unauthorizedResponse = await getAuthedRoute(
    outsider.token,
    `/documents/${created.id}/purge`,
  );
  expect(unauthorizedResponse.status).toBe(403);
  await expect(unauthorizedResponse.json()).resolves.toEqual({
    error: "Forbidden",
  });

  const ownerResponse = await getAuthedRoute(
    owner.token,
    `/documents/${created.id}/purge`,
  );
  expect(ownerResponse.status).toBe(409);
});
