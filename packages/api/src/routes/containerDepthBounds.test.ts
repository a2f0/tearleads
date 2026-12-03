import { beforeAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { MAX_CONTAINER_PATH_LENGTH } from "@tearleads/validators/util";
import { eq, inArray } from "drizzle-orm";
import { withMetadataDocumentForCreate } from "../../test/helpers/containerCreateRequests";
import { createContainerDepthFixture } from "../../test/helpers/containerDepthFixture";
import { buildChildCreateRequest } from "../../test/helpers/containerMutationArtifactKit";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import { kekStateFromContainerResponse } from "../../test/helpers/keyingWriterProjectionKit";
import { buildContainerMoveRequest } from "../../test/helpers/keyingWriterProjectionMove";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../test/helpers/servedWriterProjection";
import { routeApp } from "../routeApp";

let fixture: Awaited<ReturnType<typeof createContainerDepthFixture>>;
beforeAll(async () => {
  fixture = await createContainerDepthFixture(99);
}, 180_000);

function submit(path: string, request: unknown) {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${fixture.owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
  });
}

/** The structural row a refused mutation must leave untouched. */
async function loadStructure(containerId: string) {
  const [row] = await db
    .select({ depth: containers.depth, parentId: containers.parentId })
    .from(containers)
    .where(eq(containers.id, containerId))
    .limit(1);
  return row ?? null;
}

/** The mutation guard's coded refusal, distinct from the readers' checks. */
async function expectPathTooDeep(response: Response) {
  expect(response.status, await response.clone().text()).toBe(409);
  await expect(response.json()).resolves.toEqual({
    code: CONTAINER_MUTATION_ERROR_CODES.pathTooDeep,
    error: "Container path exceeds maximum depth",
  });
}

async function assertReadable(containerId: string) {
  const response = await queryContainerWriterProjectionRequest(
    containerId,
    fixture.owner.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  decodeServedContainerProjection(await response.json());
}

test("each create stores one more than its parent's depth, up to the limit", async () => {
  const ids = fixture.chain.map((entry) => entry.kekState.containerId);
  const rows = await db
    .select({ depth: containers.depth, id: containers.id })
    .from(containers)
    .where(inArray(containers.id, ids));
  const depthById = new Map(rows.map((row) => [row.id, row.depth]));
  // The 100-container chain is the valid boundary: depths zero through 99.
  expect(ids.map((id) => depthById.get(id))).toEqual(ids.map((_, i) => i));
  expect(ids).toHaveLength(MAX_CONTAINER_PATH_LENGTH);
});

test("create refuses a child beyond the readable path depth", async () => {
  const parent = fixture.chain.at(-1);
  if (!parent) throw new Error("Missing deepest parent");
  await assertReadable(parent.kekState.containerId);
  const request = await buildChildCreateRequest({
    root: parent,
    parentPath: fixture.chain.slice(0, -1).map((entry) => entry.bundle),
    signer: fixture.owner,
  });
  const response = await submit(
    "/containers/with-metadata-document",
    await withMetadataDocumentForCreate({
      container: request,
      parent: parent.bundle,
      signer: fixture.owner,
    }),
  );
  await expectPathTooDeep(response);
  const containerId = Reflect.get(request.event, "objectId");
  if (typeof containerId !== "string") throw new Error("Missing container id");
  await expect(loadStructure(containerId)).resolves.toBeNull();
}, 30_000);

test("move refuses a leaf beyond the readable path depth", async () => {
  const destination = fixture.chain.at(-1);
  if (!destination) throw new Error("Missing destination");
  const leaf = await createChildContainer({
    parent: fixture.root,
    signer: fixture.owner,
  });
  const request = await buildContainerMoveRequest({
    destinationParent: destination.bundle,
    destinationParentKekState: destination.kekState,
    destinationParentPath: fixture.chain.map((entry) => entry.bundle),
    previous: leaf.accessManifest,
    previousContainerPath: [fixture.root.bundle, leaf.accessManifest],
    previousKekState: await kekStateFromContainerResponse(leaf),
    signer: fixture.owner,
  });
  const before = await loadStructure(leaf.containerId);
  const response = await submit(
    `/containers/${leaf.containerId}/move`,
    request,
  );
  await expectPathTooDeep(response);
  await expect(loadStructure(leaf.containerId)).resolves.toEqual(before);
  await assertReadable(leaf.containerId);
}, 30_000);

test("move accounts for the entire subtree before changing depths", async () => {
  const destination = fixture.chain.at(-2);
  if (!destination) throw new Error("Missing destination");
  const parent = await createChildContainer({
    parent: fixture.root,
    signer: fixture.owner,
  });
  const child = await createChildContainer({
    parent: {
      bundle: parent.accessManifest,
      kekState: await kekStateFromContainerResponse(parent),
    },
    parentPath: [fixture.root.bundle],
    signer: fixture.owner,
  });
  const request = await buildContainerMoveRequest({
    destinationParent: destination.bundle,
    destinationParentKekState: destination.kekState,
    destinationParentPath: fixture.chain
      .slice(0, -1)
      .map((entry) => entry.bundle),
    previous: parent.accessManifest,
    previousContainerPath: [fixture.root.bundle, parent.accessManifest],
    previousKekState: await kekStateFromContainerResponse(parent),
    signer: fixture.owner,
  });
  const parentBefore = await loadStructure(parent.containerId);
  const childBefore = await loadStructure(child.containerId);
  const response = await submit(
    `/containers/${parent.containerId}/move`,
    request,
  );
  await expectPathTooDeep(response);
  await expect(loadStructure(parent.containerId)).resolves.toEqual(
    parentBefore,
  );
  await expect(loadStructure(child.containerId)).resolves.toEqual(childBefore);
  await assertReadable(child.containerId);
}, 30_000);

test("move permits a subtree whose deepest child reaches the readable limit", async () => {
  const destination = fixture.chain.at(-3);
  if (!destination) throw new Error("Missing destination");
  const parent = await createChildContainer({
    parent: fixture.root,
    signer: fixture.owner,
  });
  const child = await createChildContainer({
    parent: {
      bundle: parent.accessManifest,
      kekState: await kekStateFromContainerResponse(parent),
    },
    parentPath: [fixture.root.bundle],
    signer: fixture.owner,
  });
  const request = await buildContainerMoveRequest({
    destinationParent: destination.bundle,
    destinationParentKekState: destination.kekState,
    destinationParentPath: fixture.chain
      .slice(0, -2)
      .map((entry) => entry.bundle),
    previous: parent.accessManifest,
    previousContainerPath: [fixture.root.bundle, parent.accessManifest],
    previousKekState: await kekStateFromContainerResponse(parent),
    signer: fixture.owner,
  });
  const response = await submit(
    `/containers/${parent.containerId}/move`,
    request,
  );
  expect(response.status, (await response.clone().text()).slice(0, 200)).toBe(
    200,
  );
  await assertReadable(child.containerId);
}, 30_000);
