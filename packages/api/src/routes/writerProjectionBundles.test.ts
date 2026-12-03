import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
  QueryContainerWriterProjectionsWireResponseSchema,
  QueryDocumentWriterProjectionsWireResponseSchema,
} from "@tearleads/validators/response";
import { authenticate } from "../../test/helpers/authenticate";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  decodeServedDocumentProjection,
  queryContainerWriterProjectionRequest,
  queryDocumentWriterProjectionRequest,
} from "../../test/helpers/servedWriterProjection";

async function served(responsePromise: Promise<Response>): Promise<unknown> {
  const response = await responsePromise;
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

test("a document projection serves each manifest once and cites it by hash", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });

  const body = await served(
    queryDocumentWriterProjectionRequest(created.id, owner.token),
  );
  const wire = QueryDocumentWriterProjectionsWireResponseSchema.parse(body);
  const item = wire.results[0];
  if (!item || "failure" in item) {
    throw new Error("Expected a served document projection");
  }
  const rootHash = root.bundle.manifestHash;
  // The root manifest is cited by the authorizing path and by the document
  // manifest's dependency path, but travels once.
  expect(item.projection.documentManifest).toBe(created.manifestHash);
  expect(
    item.projection.authorizingContainerPaths.map(({ path }) => path),
  ).toEqual([[rootHash]]);
  expect(item.projection.documentManifestContainerPaths).toEqual([[rootHash]]);
  expect(Object.keys(wire.bundles).sort()).toEqual(
    [rootHash, created.manifestHash].sort(),
  );

  // A served state leaves off what the bundle's signed bytes name (the
  // container public key among them); decoding fills the stored state back.
  const servedRoot = wire.bundles[rootHash];
  if (!servedRoot) throw new Error("root bundle not served");
  expect(servedRoot.state).not.toHaveProperty("containerKeyPublicKey");
  expect(servedRoot.state).not.toHaveProperty("containerId");
  const rebuilt = { ...servedRoot, state: root.bundle.state };
  const decoded = decodeServedDocumentProjection(body);
  expect(decoded.documentManifestContainerPaths[0]?.[0]).toEqual(rebuilt);
  expect(decoded.authorizingContainerPaths[0]?.path[0]).toEqual(rebuilt);
});

test("a container projection cites its path and KEK history by hash", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });

  const body = await served(
    queryContainerWriterProjectionRequest(child.containerId, owner.token),
  );
  const wire = QueryContainerWriterProjectionsWireResponseSchema.parse(body);
  const item = wire.results[0];
  if (!item || "failure" in item) {
    throw new Error("Expected a served container projection");
  }
  expect(item.projection.path).toEqual([
    root.bundle.manifestHash,
    child.accessManifest.manifestHash,
  ]);
  const cited = new Set([
    ...item.projection.path,
    ...item.projection.containerKeks.flatMap(
      (kek) => kek.containerManifestHistory,
    ),
  ]);
  expect(new Set(Object.keys(wire.bundles))).toEqual(cited);

  const decoded = decodeServedContainerProjection(body);
  expect(decoded.path.map((bundle) => bundle.manifestHash)).toEqual(
    item.projection.path,
  );
});
