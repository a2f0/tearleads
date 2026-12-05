import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { db } from "@tearleads/api-shared/postgres";
import { containerKeyEpochs } from "@tearleads/api-shared/schema";
import { ContainerMutationService } from "@tearleads/client-sdk";
import {
  DOCUMENT_PROJECTION_ERROR_CODES,
  decodeDocumentWriterProjectionBatch,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { createAncestorSdkContext } from "../../../test/helpers/ancestorSdkRepair";
import { createEncryptedColdDocument } from "../../../test/helpers/coldSdkRematerialization";
import { linkEncryptedColdDocument } from "../../../test/helpers/linkEncryptedColdDocument";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import { routeApp } from "../../routeApp";

async function querySingleDocumentProjection(
  token: string,
  documentId: string,
) {
  const response = await routeApp.request(
    "/documents/writer-projections/query",
    {
      body: JSON.stringify({ documentIds: [documentId] }),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(response.status).toBe(200);
  const wire = await response.json();
  if (!isQueryDocumentWriterProjectionsWireResponse(wire)) {
    throw new Error("Expected valid batch document writer-projection response");
  }
  const decoded = decodeDocumentWriterProjectionBatch(wire);
  const item = decoded?.[0];
  if (!item) throw new Error("Expected single batch projection item");
  return item;
}

test("POST /documents/writer-projections/query serves co-linked public paths only to authorized writers and admins, omits secrets, and reports 409 on target mismatch", async () => {
  const tree = await createOwnedTree(3);
  const [writer, admin, reader] = tree.members;
  if (!writer || !admin || !reader) {
    throw new Error("Expected writer, admin, and reader");
  }

  const context = await createAncestorSdkContext(
    tree.owner,
    tree.organizationId,
    writer,
    admin,
    reader,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => routeApp.fetch(request),
  });
  const ownerApi = new ApiClient(server.url.origin);
  ownerApi.setAuthToken(tree.owner.token);
  const ownerContainers = new ContainerMutationService({
    api: ownerApi,
    encapsulationSecretKey: context.common.targetSecretKey,
    execSql: context.common.execSql,
    reportSecurityIncident: async () => undefined,
    resolveTrustedUserIdentity: context.resolveTrustedUserIdentity,
  });

  try {
    const folderA = await tree.createChild(tree.rootId);
    const folderB = await tree.createChild(tree.rootId);
    const created = await createEncryptedColdDocument({
      containerId: folderA,
      organizationId: tree.organizationId,
      owner: tree.owner,
    });
    await linkEncryptedColdDocument({
      apiClient: ownerApi,
      context,
      documentId: created.documentId,
      owner: tree.owner,
      targetContainerId: folderB,
    });

    // Rekey folderB once so its current head is a container.rekey manifest
    // (carrying keyringHash) with a signed predecessor in history.
    expect(
      await ownerContainers.rekeyRemoteContainer({
        ...context.mutation,
        containerId: folderB,
      }),
    ).not.toBeNull();

    // Share only folderA: writer gets write access, admin gets admin access,
    // reader gets read-only access. None has any access to folderB.
    expect(
      await ownerContainers.shareRemoteContainer({
        ...context.mutation,
        accessLevel: "write",
        containerId: folderA,
        recipientUserId: writer.userId,
      }),
    ).not.toBeNull();
    expect(
      await ownerContainers.shareRemoteContainer({
        ...context.mutation,
        accessLevel: "admin",
        containerId: folderA,
        recipientUserId: admin.userId,
      }),
    ).not.toBeNull();
    expect(
      await ownerContainers.shareRemoteContainer({
        ...context.mutation,
        accessLevel: "read",
        containerId: folderA,
        recipientUserId: reader.userId,
      }),
    ).not.toBeNull();

    // 1. Authorized writer receives folderB's public manifest path and its
    //    signed predecessor history (needed to verify the chain from genesis)
    //    with an exact structural allowlist and zero KEKs/wraps/sealed keyrings.
    const writerItem = await querySingleDocumentProjection(
      writer.token,
      created.documentId,
    );
    if ("failure" in writerItem) {
      throw new Error(`Unexpected writer failure: ${writerItem.failure.error}`);
    }
    const writerProjection = writerItem.projection;
    expect(
      writerProjection.authorizingContainerPaths.map(
        (entry) => entry.containerId,
      ),
    ).toEqual([folderA]);
    expect(writerProjection.linkedContainerPublicPaths).toHaveLength(1);
    const [publicEntry] = writerProjection.linkedContainerPublicPaths ?? [];
    if (!publicEntry) throw new Error("Expected co-linked public path");
    expect(Object.keys(publicEntry).sort()).toEqual([
      "containerId",
      "containerKeyEpoch",
      "path",
    ]);
    expect(publicEntry.containerId).toBe(folderB);
    expect(publicEntry.containerKeyEpoch).toBe(2);
    expect(publicEntry.path.length).toBeGreaterThanOrEqual(2);
    const FORBIDDEN_SECRET_FIELDS = new Set([
      "wrappedKey",
      "wrappingMetadata",
      "keyring",
      "sealedKeyring",
      "predecessorBridge",
      "containerKeks",
    ]);
    for (const bundle of publicEntry.path) {
      expect(Object.keys(bundle).sort()).toEqual([
        "event",
        "manifest",
        "manifestHash",
        "state",
      ]);
      if (typeof bundle.event.body === "object" && bundle.event.body !== null) {
        for (const bodyKey of Object.keys(bundle.event.body)) {
          expect(FORBIDDEN_SECRET_FIELDS.has(bodyKey)).toBe(false);
        }
      }
    }
    const leaf = publicEntry.path.at(-1);
    const leafPredecessor = leaf
      ? Reflect.get(leaf.manifest, "previousManifestHash")
      : undefined;
    if (typeof leafPredecessor !== "string" || leafPredecessor.length === 0) {
      throw new Error("Expected rekeyed leaf to carry previousManifestHash");
    }
    expect(
      writerProjection.documentContainerManifestHistory.map(
        (bundle) => bundle.manifestHash,
      ),
    ).toContain(leafPredecessor);

    // 1b. Authorized admin also receives folderB's co-linked public path.
    const adminItem = await querySingleDocumentProjection(
      admin.token,
      created.documentId,
    );
    if ("failure" in adminItem) {
      throw new Error(`Unexpected admin failure: ${adminItem.failure.error}`);
    }
    expect(adminItem.projection.linkedContainerPublicPaths).toHaveLength(1);
    expect(
      adminItem.projection.linkedContainerPublicPaths?.[0]?.containerId,
    ).toBe(folderB);

    // 2. Read-only member does not receive linkedContainerPublicPaths at all.
    const readerItem = await querySingleDocumentProjection(
      reader.token,
      created.documentId,
    );
    if ("failure" in readerItem) {
      throw new Error(`Unexpected reader failure: ${readerItem.failure.error}`);
    }
    const readerProjection = readerItem.projection;
    expect(
      readerProjection.authorizingContainerPaths.map(
        (entry) => entry.containerId,
      ),
    ).toEqual([folderA]);
    expect(readerProjection.linkedContainerPublicPaths).toBeUndefined();

    // 3. Mismatched KEK epoch manifest hash on co-linked folderB fails with 409 kekTargetsUnavailable.
    await db
      .update(containerKeyEpochs)
      .set({ accessManifestHash: "f".repeat(64) })
      .where(eq(containerKeyEpochs.containerId, folderB));
    const mismatchItem = await querySingleDocumentProjection(
      writer.token,
      created.documentId,
    );
    expect(mismatchItem).toMatchObject({
      documentId: created.documentId,
      failure: {
        code: DOCUMENT_PROJECTION_ERROR_CODES.kekTargetsUnavailable,
        status: 409,
      },
    });
  } finally {
    server.stop(true);
    context.close();
  }
}, 30_000);
