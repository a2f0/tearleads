import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { isDocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containers/containerRekey";
import { buildRotatedRootSyncRequest } from "../../../test/helpers/documents/createDocumentFixtures";
import { postDocumentRoute } from "../../../test/helpers/documents/routeFixtures";
import { registeredRootDocument } from "../../../test/helpers/keyingWriterProjectionKit";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { listDocumentContentWriteDependencyHashes } from "../../access/read/contentWriteDependencies";

test("a write retains its advanced linked head independently of the original link citation", async () => {
  const { created, owner, root } = await registeredRootDocument();
  const rekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  expect(rekey.bundle.manifestHash).not.toBe(root.bundle.manifestHash);
  const organizationId = String(
    Reflect.get(created.accessManifest.state, "organizationId"),
  );
  const { request } = await buildRotatedRootSyncRequest({
    created,
    envelopeSeed: "advanced-root",
    organizationId,
    owner,
    rotatedRoot: rekey,
  });
  const synced = await postDocumentRoute(owner.token, created.id, "sync", {
    ...request,
    containerRekeys: [rekey.request],
    inlineRekeyCommitId: "a".repeat(64),
  });
  if (synced.status !== 200) throw new Error(await synced.text());
  expect(
    await listDocumentContentWriteDependencyHashes(created.id, db),
  ).toEqual([rekey.bundle.manifestHash]);
  const response = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );
  expect(response.status).toBe(200);
  const projection = decodeServedDocumentProjection(await response.json());
  if (!isDocumentWriterProjectionResponse(projection))
    throw new Error("Expected writer projection");
  expect(projection.documentManifest.manifestHash).toBe(created.manifestHash);
  const retained = projection.documentManifestContainerPaths
    .flat()
    .map((bundle) => bundle.manifestHash);
  expect(retained).toContain(root.bundle.manifestHash);
  expect(retained).toContain(rekey.bundle.manifestHash);
});
