import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { addOrganizationMember } from "../../../test/helpers/organizationMembership";
import { isPathCurrent } from "../../../test/helpers/ownedContainerTree";
import {
  buildBareRekeyMutation,
  createPureApiChild,
  fetchContainerProjection,
  rekeyPureApiContainer,
  sharePureApiContainer,
} from "../../../test/helpers/pureApiContainerOps";
import {
  createPureApiDocument,
  syncPureApiDocument,
} from "../../../test/helpers/pureApiDocumentOps";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

// #2340 finding 1. root -> intermediate -> leaf, the writer granted on the leaf
// alone. The writer can never re-key the intermediate (a rekey is authorized
// over the root-to-target path, which a leaf grant is not on) and is never
// given its key. So a rotation may not leave it stale: it carries the
// intermediate's rekey in its own transaction, and the writer's next write
// depends on no other device.

test("a rotation carries the levels above a granted container, so a leaf-only writer never waits", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const writer = createTestUser();
  await registerUser(writer);
  await authenticate(writer);
  const root = await bootstrapRoot(owner);
  const rootId = root.kekState.containerId;
  const organizationId = Reflect.get(root.bundle.state, "organizationId");
  if (typeof organizationId !== "string")
    throw new Error("Expected root organization");
  await addOrganizationMember({ actor: owner, member: writer, organizationId });

  const intermediateId = await createPureApiChild(owner, rootId);
  const leafId = await createPureApiChild(owner, intermediateId);
  const created = await createPureApiDocument({
    containerId: leafId,
    owner,
  });
  await sharePureApiContainer({
    accessLevel: "write",
    containerId: leafId,
    recipient: writer,
    signer: owner,
  });

  // A rotation that would strand the intermediate is refused whole, and
  // names what it must carry.
  const rootProjection = await fetchContainerProjection(owner, rootId);
  const bare = await buildBareRekeyMutation(owner, rootId);
  const refused = await routeApp.request(`/containers/${rootId}/rekey`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(bare.request),
  });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    code: "container_descendant_rekeys_required",
    requiredContainerIds: [intermediateId],
  });
  const afterRefusal = await fetchContainerProjection(owner, rootId);
  expect(afterRefusal.kekState.containerKeyEpochId).toBe(
    rootProjection.kekState.containerKeyEpochId,
  );

  // Answering that refusal carries the intermediate's rekey atomically.
  const rotated = await rekeyPureApiContainer(owner, rootId);
  expect(rotated?.containerRekeys?.map((rekey) => rekey.containerId)).toEqual([
    intermediateId,
  ]);
  const intermediate = await fetchContainerProjection(owner, intermediateId);
  expect(isPathCurrent(intermediate.containerKeks)).toBe(true);
  expect(intermediate.containerKeks.at(-2)?.containerKeyEpochId).not.toBe(
    rootProjection.kekState.containerKeyEpochId,
  );

  // No other device acts from here on. The writer's first write succeeds,
  // re-keying only its own leaf inline on the way.
  const written = await syncPureApiDocument({
    documentId: created.documentId,
    repairStaleContainers: true,
    writer,
  });
  expect(written.status, JSON.stringify(written.body)).toBe(200);
  const leafAfter = await fetchContainerProjection(owner, leafId);
  expect(isPathCurrent(leafAfter.containerKeks)).toBe(true);
}, 180_000);

// Grants nest. With root -> a -> b -> c -> d, `b` granted to one writer and `d`
// to another, a root rotation strands `a` (above `b`) and `b`, `c` (above `d`).
// `d` is its grantee's own to repair.

test("nested grants: every level above any granted container rides the rotation", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const upper = createTestUser();
  await registerUser(upper);
  await authenticate(upper);
  const lower = createTestUser();
  await registerUser(lower);
  await authenticate(lower);
  const root = await bootstrapRoot(owner);
  const rootId = root.kekState.containerId;
  const organizationId = Reflect.get(root.bundle.state, "organizationId");
  if (typeof organizationId !== "string")
    throw new Error("Expected root organization");
  for (const member of [upper, lower]) {
    await addOrganizationMember({ actor: owner, member, organizationId });
  }

  const chain: string[] = [];
  let parentContainerId = rootId;
  for (let level = 0; level < 4; level += 1) {
    const childId = await createPureApiChild(owner, parentContainerId);
    chain.push(childId);
    parentContainerId = childId;
  }
  const [a, b, c, d] = chain;
  if (!a || !b || !c || !d) throw new Error("Expected four levels");
  const created = await createPureApiDocument({
    containerId: d,
    owner,
  });
  for (const [containerId, recipient] of [
    [b, upper],
    [d, lower],
  ] as const) {
    await sharePureApiContainer({
      accessLevel: "write",
      containerId,
      recipient,
      signer: owner,
    });
  }

  const rotated = await rekeyPureApiContainer(owner, rootId);
  expect(rotated?.containerRekeys?.map((rekey) => rekey.containerId)).toEqual([
    a,
    b,
    c,
  ]);
  const deepest = await fetchContainerProjection(owner, d);
  expect(isPathCurrent(deepest.containerKeks.slice(0, -1))).toBe(true);

  const written = await syncPureApiDocument({
    documentId: created.documentId,
    repairStaleContainers: true,
    writer: lower,
  });
  expect(written.status, JSON.stringify(written.body)).toBe(200);
  const dAfter = await fetchContainerProjection(owner, d);
  expect(isPathCurrent(dAfter.containerKeks)).toBe(true);
}, 180_000);
