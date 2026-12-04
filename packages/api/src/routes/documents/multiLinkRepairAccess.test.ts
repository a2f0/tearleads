import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { ContainerMutationService } from "@tearleads/client-sdk";
import { createAncestorSdkContext } from "../../../test/helpers/ancestorSdkRepair";
import { createEncryptedColdDocument } from "../../../test/helpers/coldSdkRematerialization";
import { createLeafWriterAncestorEdit } from "../../../test/helpers/leafWriterAncestorEdit";
import { linkEncryptedColdDocument } from "../../../test/helpers/linkEncryptedColdDocument";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import { routeApp } from "../../routeApp";

for (const accessLevel of ["write", "read"] as const) {
  test(`a ${accessLevel} member handles repair of a read-only linked target`, async () => {
    const tree = await createOwnedTree(1);
    const [writer] = tree.members;
    if (!writer) throw new Error("Expected writer");
    const context = await createAncestorSdkContext(
      tree.owner,
      tree.organizationId,
      writer,
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => routeApp.fetch(request),
    });
    const apiClient = new ApiClient(server.url.origin);
    apiClient.setAuthToken(tree.owner.token);
    const writerApi = new ApiClient(server.url.origin);
    writerApi.setAuthToken(writer.token);
    const ownerContainers = new ContainerMutationService({
      api: apiClient,
      encapsulationSecretKey: context.common.targetSecretKey,
      execSql: context.common.execSql,
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity: context.resolveTrustedUserIdentity,
    });
    try {
      const writable = await tree.createChild(tree.rootId);
      const otherParent = await tree.createChild(tree.rootId);
      const readable = await tree.createChild(otherParent);
      const created = await createEncryptedColdDocument({
        containerId: writable,
        organizationId: tree.organizationId,
        owner: tree.owner,
      });
      await linkEncryptedColdDocument({
        apiClient,
        context,
        documentId: created.documentId,
        owner: tree.owner,
        targetContainerId: readable,
      });
      expect(
        await ownerContainers.shareRemoteContainer({
          ...context.mutation,
          containerId: writable,
          accessLevel,
          recipientUserId: writer.userId,
        }),
      ).not.toBeNull();
      expect(
        await ownerContainers.shareRemoteContainer({
          ...context.mutation,
          containerId: readable,
          accessLevel: "read",
          recipientUserId: writer.userId,
        }),
      ).not.toBeNull();
      // Rotating `otherParent` above the multi-linked container `readable` must
      // carry `readable`'s rekey atomically (#3588 B1), so `readable` is never
      // left stale below `otherParent`. A writer with write access through the
      // other link can therefore commit immediately without waiting on another
      // member to repair `readable`; a read-only member is still refused.
      const rotated = await ownerContainers.rekeyRemoteContainer({
        ...context.mutation,
        containerId: otherParent,
      });
      expect(
        rotated?.response.containerRekeys?.map((rekey) => rekey.containerId),
      ).toEqual([readable]);
      const edit = await createLeafWriterAncestorEdit({
        apiClient: writerApi,
        documentId: created.documentId,
        organizationId: tree.organizationId,
        owner: tree.owner,
        writer,
      });
      try {
        if (accessLevel === "write") {
          const written = await edit.attemptWrite();
          expect(written?.settledPendingUpdateIds).toContain(edit.updateId);
          expect(edit.abandoned).toEqual([]);
          expect(edit.terminalCodes).toEqual([]);
          expect(edit.standaloneRepairs).toEqual([]);
        } else {
          expect(await edit.attemptWrite()).toBeNull();
          expect(edit.abandoned).toEqual(["the sync submit failed terminally"]);
          expect(edit.terminalFailures).toEqual([
            { code: undefined, status: 403 },
          ]);
          expect(edit.standaloneRepairs).toEqual([]);
        }
      } finally {
        edit.close();
      }
    } finally {
      await server.stop(true);
      context.close();
      tree.close();
    }
  }, 180_000);
}
