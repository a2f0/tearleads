import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containerKeyEpochs } from "@tearleads/api-shared/schema";
import {
  DOCUMENT_PROJECTION_ERROR_CODES,
  decodeDocumentWriterProjectionBatch,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { postJson } from "../../../../test/helpers/containers/containerMutationRoutes";
import { createOwnedTree } from "../../../../test/helpers/containers/ownedContainerTree";
import {
  rekeyPureApiContainer,
  sharePureApiContainer,
} from "../../../../test/helpers/containers/pureApiContainerOps";
import {
  createPureApiDocument,
  linkPureApiDocument,
} from "../../../../test/helpers/documents/pureApiDocumentOps";

async function querySingleDocumentProjection(
  token: string,
  documentId: string,
) {
  const response = await postJson({
    path: "/documents/writer-projections/query",
    request: { documentIds: [documentId] },
    token,
  });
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

async function expectDocumentProjectionSuccess(
  token: string,
  documentId: string,
  role: string,
) {
  const item = await querySingleDocumentProjection(token, documentId);
  if ("failure" in item) {
    throw new Error(`Unexpected ${role} failure: ${item.failure.error}`);
  }
  return item.projection;
}

test("POST /documents/writer-projections/query serves co-linked public paths only to authorized writers and admins, omits secrets, and reports 409 on target mismatch", async () => {
  const tree = await createOwnedTree(3);
  const [writer, admin, reader] = tree.members;
  if (!writer || !admin || !reader) {
    throw new Error("Expected writer, admin, and reader");
  }

  try {
    const folderA = await tree.createChild(tree.rootId);
    const folderB = await tree.createChild(tree.rootId);
    const created = await createPureApiDocument({
      containerId: folderA,
      owner: tree.owner,
    });
    await linkPureApiDocument({
      documentId: created.documentId,
      owner: tree.owner,
      targetContainerId: folderB,
    });

    // Rekey folderB once so its current head is a container.rekey manifest
    // (carrying keyringHash) with a signed predecessor in history.
    expect(await rekeyPureApiContainer(tree.owner, folderB)).not.toBeNull();

    // Share only folderA: writer gets write access, admin gets admin access,
    // reader gets read-only access. None has any access to folderB.
    for (const [accessLevel, recipient] of [
      ["write", writer],
      ["admin", admin],
      ["read", reader],
    ] as const) {
      await sharePureApiContainer({
        accessLevel,
        containerId: folderA,
        recipient,
        signer: tree.owner,
      });
    }

    // 1. Authorized writer receives folderB's public manifest path and its
    //    signed predecessor history (needed to verify the chain from genesis)
    //    with an exact structural allowlist and zero KEKs/wraps/sealed keyrings.
    const writerProjection = await expectDocumentProjectionSuccess(
      writer.token,
      created.documentId,
      "writer",
    );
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
    const adminProjection = await expectDocumentProjectionSuccess(
      admin.token,
      created.documentId,
      "admin",
    );
    expect(adminProjection.linkedContainerPublicPaths).toHaveLength(1);
    expect(adminProjection.linkedContainerPublicPaths?.[0]?.containerId).toBe(
      folderB,
    );

    // 2. Read-only member does not receive linkedContainerPublicPaths at all.
    const readerProjection = await expectDocumentProjectionSuccess(
      reader.token,
      created.documentId,
      "reader",
    );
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
    tree.close();
  }
}, 30_000);
