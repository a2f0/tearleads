import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { ContainerMutationService } from "@tearleads/client-sdk";
import { createAncestorSdkContext } from "../../../test/helpers/ancestorSdkRepair";
import { createEncryptedColdDocument } from "../../../test/helpers/coldSdkRematerialization";
import { linkEncryptedColdDocument } from "../../../test/helpers/linkEncryptedColdDocument";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../test/helpers/ownedContainerTree";
import { routeApp } from "../../routeApp";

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
  const context = await createAncestorSdkContext(
    tree.owner,
    tree.organizationId,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => routeApp.fetch(request),
  });
  try {
    const apiClient = new ApiClient(server.url.origin);
    apiClient.setAuthToken(tree.owner.token);

    const singleOnly = await tree.createChild(tree.rootId);
    await createEncryptedColdDocument({
      containerId: singleOnly,
      organizationId: tree.organizationId,
      owner: tree.owner,
    });

    // While only single-linked documents exist, rotating `root` owes nothing.
    expect(await tree.rotateRoot()).toEqual([]);

    const mid = await tree.createChild(tree.rootId);
    const linkedLeaf = await tree.createChild(mid);
    const other = await tree.createChild(tree.rootId);
    const doc = await createEncryptedColdDocument({
      containerId: linkedLeaf,
      organizationId: tree.organizationId,
      owner: tree.owner,
    });

    // Link `doc` to `other` -> `doc` now has 2 links: `other` (depth 1) and
    // `linkedLeaf` (depth 2 under `mid`). Neither has any direct grant.
    await linkEncryptedColdDocument({
      apiClient,
      context,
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

    // SDK root rotation carries `[...sorted(mid, other), linkedLeaf]` and
    // leaves every multi-linked path current.
    expect(await tree.rotateRoot()).toEqual(expectedRootClosure);
    expect(isPathCurrent(await tree.keksOf(linkedLeaf))).toBe(true);
    expect(isPathCurrent(await tree.keksOf(other))).toBe(true);
  } finally {
    await server.stop(true);
    context.close();
    tree.close();
  }
}, 180_000);

test("multi-linked document spanning root (depth 0) and child (depth 1) owes child on root rotation", async () => {
  const tree = await createOwnedTree(0);
  const context = await createAncestorSdkContext(
    tree.owner,
    tree.organizationId,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => routeApp.fetch(request),
  });
  try {
    const apiClient = new ApiClient(server.url.origin);
    apiClient.setAuthToken(tree.owner.token);

    const child = await tree.createChild(tree.rootId);
    const doc = await createEncryptedColdDocument({
      containerId: tree.rootId,
      organizationId: tree.organizationId,
      owner: tree.owner,
    });
    await linkEncryptedColdDocument({
      apiClient,
      context,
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
    await server.stop(true);
    context.close();
    tree.close();
  }
}, 180_000);

test("self-revoke above an ungranted multi-linked container refuses with container_descendant_rekeys_inaccessible", async () => {
  const tree = await createOwnedTree(1);
  const [adminMember] = tree.members;
  if (!adminMember) throw new Error("Expected admin member");
  const ownerCtx = await createAncestorSdkContext(
    tree.owner,
    tree.organizationId,
    adminMember,
  );
  const memberCtx = await createAncestorSdkContext(
    adminMember,
    tree.organizationId,
    tree.owner,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => routeApp.fetch(request),
  });
  try {
    const ownerApi = new ApiClient(server.url.origin);
    ownerApi.setAuthToken(tree.owner.token);
    const ownerContainers = new ContainerMutationService({
      api: ownerApi,
      encapsulationSecretKey: ownerCtx.common.targetSecretKey,
      execSql: ownerCtx.common.execSql,
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity: ownerCtx.resolveTrustedUserIdentity,
    });

    const branch = await tree.createChild(tree.rootId);
    const sub = await tree.createChild(branch);
    const doc = await createEncryptedColdDocument({
      containerId: branch,
      organizationId: tree.organizationId,
      owner: tree.owner,
    });
    await linkEncryptedColdDocument({
      apiClient: ownerApi,
      context: ownerCtx,
      documentId: doc.documentId,
      owner: tree.owner,
      targetContainerId: sub,
    });
    expect(
      await ownerContainers.shareRemoteContainer({
        ...ownerCtx.mutation,
        accessLevel: "admin",
        containerId: branch,
        recipientUserId: adminMember.userId,
      }),
    ).not.toBeNull();

    // `adminMember` self-revokes on `branch`. `sub` holds a multi-linked doc
    // and has no separate grant for `adminMember`, so self-revoke cannot carry
    // `sub`'s rekey and is refused atomically.
    const refusals: unknown[] = [];
    const submit = memberCtx.common.apiClient.revokeContainerResult?.bind(
      memberCtx.common.apiClient,
    );
    if (!submit) throw new Error("Expected status-bearing revoke");
    memberCtx.common.apiClient.revokeContainerResult = async (id, request) => {
      const result = await submit(id, request);
      refusals.push(result);
      return result;
    };
    const revoked = await memberCtx.containers.revokeRemoteContainer({
      ...memberCtx.mutation,
      containerId: branch,
      revokedSubject: {
        subjectId: adminMember.userId,
        subjectType: "user",
      },
    });
    expect(revoked).toBeNull();
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      code: "container_descendant_rekeys_inaccessible",
      ok: false,
      requiredContainerIds: [sub],
      status: 409,
    });
    // Rollback verified: `sub` stayed on its original epoch.
    expect(isPathCurrent(await tree.keksOf(sub))).toBe(true);
  } finally {
    await server.stop(true);
    memberCtx.close();
    ownerCtx.close();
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
