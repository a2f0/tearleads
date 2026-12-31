import { expect, test } from "bun:test";
import { buildRevokeRequest } from "../../../../test/helpers/containers/containerMutationRotations";
import { postMutation } from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../../test/helpers/containers/ownedContainerTree";
import {
  fetchContainerProjection,
  sharePureApiContainer,
} from "../../../../test/helpers/containers/pureApiContainerOps";
import {
  createPureApiDocument,
  linkPureApiDocument,
} from "../../../../test/helpers/documents/pureApiDocumentOps";
import { routeApp } from "../../../routeApp";

function postRekey(token: string, containerId: string, body: unknown) {
  return routeApp.request(`/containers/${containerId}/rekey`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

// #3588 B1: containers holding a multi-linked document (>= 2 linked containers)
// and their proper ancestors strictly below the rotated container are owed by
// every rotation, even when neither container carries a direct grant. A single-
// linked document's container is NOT included.

test("ancestor rotation carries multi-linked containers and their ancestors, excluding single-linked documents", async () => {
  const tree = await createOwnedTree(0);
  try {
    const singleOnly = await tree.createChild(tree.rootId);
    await createPureApiDocument({
      containerId: singleOnly,
      owner: tree.owner,
    });

    // While only single-linked documents exist, rotating `root` owes nothing.
    expect(await tree.rotateRoot()).toEqual([]);

    const mid = await tree.createChild(tree.rootId);
    const linkedLeaf = await tree.createChild(mid);
    const other = await tree.createChild(tree.rootId);
    const doc = await createPureApiDocument({
      containerId: linkedLeaf,
      owner: tree.owner,
    });

    // Link `doc` to `other` -> `doc` now has 2 links: `other` (depth 1) and
    // `linkedLeaf` (depth 2 under `mid`). Neither has any direct grant.
    await linkPureApiDocument({
      documentId: doc.documentId,
      owner: tree.owner,
      targetContainerId: other,
    });

    // Bare root rekey is refused and names `{mid, other}` (depth 1, sorted)
    // followed by `linkedLeaf` (depth 2). `singleOnly` is never owed.
    const expectedRootClosure = [...[mid, other].sort(), linkedLeaf];
    const refusedRoot = await postRekey(
      tree.owner.token,
      tree.rootId,
      await tree.bareRootRekeyRequest(),
    );
    expect(refusedRoot.status).toBe(409);
    expect(await refusedRoot.json()).toMatchObject({
      code: "container_descendant_rekeys_required",
      requiredContainerIds: expectedRootClosure,
    });

    // Bare rekey of `mid` owes only `linkedLeaf` (not `other` on a sibling branch).
    const refusedMid = await postRekey(
      tree.owner.token,
      mid,
      await tree.bareRekeyRequest(mid),
    );
    expect(refusedMid.status).toBe(409);
    expect(await refusedMid.json()).toMatchObject({
      code: "container_descendant_rekeys_required",
      requiredContainerIds: [linkedLeaf],
    });

    // Rotating `linkedLeaf` itself owes nothing (not strictly below itself).
    const rotatedLeaf = await postRekey(
      tree.owner.token,
      linkedLeaf,
      await tree.bareRekeyRequest(linkedLeaf),
    );
    expect(rotatedLeaf.status).toBe(200);

    // Root rotation carries `[...sorted(mid, other), linkedLeaf]` and
    // leaves every multi-linked path current.
    expect(await tree.rotateRoot()).toEqual(expectedRootClosure);
    expect(isPathCurrent(await tree.keksOf(linkedLeaf))).toBe(true);
    expect(isPathCurrent(await tree.keksOf(other))).toBe(true);
  } finally {
    tree.close();
  }
}, 180_000);

test("multi-linked document spanning root (depth 0) and child (depth 1) owes child on root rotation", async () => {
  const tree = await createOwnedTree(0);
  try {
    const child = await tree.createChild(tree.rootId);
    const doc = await createPureApiDocument({
      containerId: tree.rootId,
      owner: tree.owner,
    });
    await linkPureApiDocument({
      documentId: doc.documentId,
      owner: tree.owner,
      targetContainerId: child,
    });

    const refused = await postRekey(
      tree.owner.token,
      tree.rootId,
      await tree.bareRootRekeyRequest(),
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "container_descendant_rekeys_required",
      requiredContainerIds: [child],
    });
    expect(await tree.rotateRoot()).toEqual([child]);
    expect(isPathCurrent(await tree.keksOf(child))).toBe(true);
  } finally {
    tree.close();
  }
}, 180_000);

test("self-revoke above an ungranted multi-linked container refuses with container_descendant_rekeys_inaccessible", async () => {
  const tree = await createOwnedTree(1);
  const [adminMember] = tree.members;
  if (!adminMember) throw new Error("Expected admin member");
  try {
    const branch = await tree.createChild(tree.rootId);
    const sub = await tree.createChild(branch);
    const doc = await createPureApiDocument({
      containerId: branch,
      owner: tree.owner,
    });
    await linkPureApiDocument({
      documentId: doc.documentId,
      owner: tree.owner,
      targetContainerId: sub,
    });
    await sharePureApiContainer({
      accessLevel: "admin",
      containerId: branch,
      recipient: adminMember,
      signer: tree.owner,
    });

    // `adminMember` self-revokes on `branch`. `sub` holds a multi-linked doc
    // and has no separate grant for `adminMember`, so self-revoke cannot carry
    // `sub`'s rekey and is refused atomically.
    const branchProj = await fetchContainerProjection(adminMember, branch);
    const revokeReq = await buildRevokeRequest({
      parentKekState: branchProj.parentKekState,
      previous: branchProj.bundle,
      previousContainerPath: branchProj.path,
      previousKekState: branchProj.kekState,
      revokedUser: adminMember,
      signer: adminMember,
    });
    const refusal = await postMutation({
      path: `/containers/${branch}/revoke`,
      request: revokeReq,
      token: adminMember.token,
    });
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toMatchObject({
      code: "container_descendant_rekeys_inaccessible",
      requiredContainerIds: [sub],
    });
    // Rollback verified: `sub` stayed on its original epoch.
    expect(isPathCurrent(await tree.keksOf(sub))).toBe(true);
  } finally {
    tree.close();
  }
}, 180_000);

test("root rotation carries more than 64 real signed descendant rekeys end-to-end", async () => {
  const tree = await createOwnedTree(1);
  const [member] = tree.members;
  if (!member) throw new Error("Expected member");
  try {
    // 7 branches of 10 intermediates each (70 carried rekeys > old cap 64)
    // with one directly granted leaf per branch: rotating root carries all 70
    // real signed descendant rekeys in one transaction and leaves every
    // intermediate path current.
    const expected = new Set<string>();
    const branchBottoms: string[] = [];
    for (let branch = 0; branch < 7; branch += 1) {
      let parentId = tree.rootId;
      for (let depth = 1; depth <= 10; depth += 1) {
        parentId = await tree.createChild(parentId);
        expected.add(parentId);
      }
      branchBottoms.push(parentId);
      const leaf = await tree.createChild(parentId);
      await tree.share(leaf, member.userId);
    }

    const carried = await tree.rotateRoot();
    expect(carried).toHaveLength(70);
    expect(new Set(carried)).toEqual(expected);
    for (const bottomId of branchBottoms) {
      expect(isPathCurrent(await tree.keksOf(bottomId))).toBe(true);
    }
  } finally {
    tree.close();
  }
}, 180_000);
