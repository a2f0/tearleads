import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  queueContendersBehindHead,
} from "../../../../test/helpers/documents/concurrencyFixtures";
import {
  expectStoredUpdateAbsent,
  postDocumentRoute,
  readStoredAccessManifestHeadHash,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  createDocument,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { loadVerifiedPrincipalPolicy } from "../../../../test/helpers/principals/principalPolicy";
import {
  grantRootThroughRotatedReadGroup,
  rotateRootGroupMembership,
} from "../../../../test/helpers/principals/rotatedReadGroupGrant";
import { recoverRegisteredRootKek } from "../../../../test/helpers/registeredRootKek";
import { registeredUser } from "../../../../test/helpers/registerUser";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a group membership rotation queued ahead of its writer rejects the stale write",
  async () => {
    const { owner, root: initialRoot } = await registeredRoot();
    const writer = await registeredUser();
    const root = await recoverRegisteredRootKek({ owner, root: initialRoot });
    const granted = await grantRootThroughRotatedReadGroup({
      accessLevel: "write",
      actor: owner,
      reader: writer,
      root,
    });
    const currentGroup = await loadVerifiedPrincipalPolicy(
      db,
      "group",
      granted.groupId,
    );
    const created = await createDocument({
      owner: writer,
      root: granted.root,
    });
    const { request: writeRequest, updateId } =
      await createSignedDocumentSyncRequest({
        created,
        owner: writer,
        root: granted.root,
      });

    const [, writeResponse] = await queueContendersBehindHead<
      Response | undefined
    >({
      contenders: [
        () =>
          rotateRootGroupMembership({
            actor: owner,
            groupId: granted.groupId,
            removedMemberUserId: writer.userId,
            root: granted.root,
          }).then(() => undefined),
        () => postDocumentRoute(writer.token, created.id, "sync", writeRequest),
      ],
      objectId: granted.root.kekState.containerId,
      objectKind: "container",
    });

    expect(writeResponse).toBeInstanceOf(Response);
    if (!(writeResponse instanceof Response)) {
      throw new Error("Expected a document sync response");
    }
    expect(writeResponse.status).toBe(403);
    expect(await writeResponse.json()).toEqual({ error: "Forbidden" });

    await expectStoredUpdateAbsent(updateId);
    const [headHash, rotatedGroup] = await Promise.all([
      readStoredAccessManifestHeadHash(
        "container",
        granted.root.kekState.containerId,
      ),
      loadVerifiedPrincipalPolicy(db, "group", granted.groupId),
    ]);
    expect(headHash).not.toBe(granted.root.bundle.manifestHash);
    expect(rotatedGroup.version).toBe(currentGroup.version + 1);
    expect(rotatedGroup.grants).toEqual(currentGroup.grants);
    expect(
      rotatedGroup.projection.some((member) => member.userId === writer.userId),
    ).toBe(false);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
