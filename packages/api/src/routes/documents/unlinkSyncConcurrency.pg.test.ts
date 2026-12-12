import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentLinkSetMutationResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { postJson } from "../../../test/helpers/containerMutationRoutes";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { queueBehindAccessManifestHead } from "../../../test/helpers/postgresConcurrency";
import { registeredUser } from "../../../test/helpers/registerUser";

const concurrencyTimeoutMs = 30_000;

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a document write queued behind an unlink fails stale",
  async () => {
    const owner = await registeredUser();
    const root = await bootstrapRoot(owner);
    const child = await createChildContainer({ parent: root, signer: owner });
    const created = await createDocument({ owner, root });
    const linkRequest = await buildDocumentLinkRequest({
      child,
      createdDocument: created,
      owner,
      root,
    });
    const linkResponse = await postJson({
      path: `/documents/${created.id}/link`,
      request: linkRequest,
      token: owner.token,
    });
    expect(linkResponse.status).toBe(200);
    const linked = await linkResponse.json();
    if (!isDocumentLinkSetMutationResponse(linked)) {
      throw new Error("Expected a linked document response");
    }

    const { request: writeRequest, updateId } =
      await createSignedDocumentSyncRequest({
        created: withDocumentMutationArtifacts(linkRequest, {
          ...linked,
          createdAt: created.createdAt,
        }),
        owner,
        root,
      });
    const unlinkRequest = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
      owner,
      root,
    });

    const [unlinkResponse, writeResponse] = await queueBehindAccessManifestHead(
      {
        objectId: created.id,
        objectKind: "document",
        requests: [
          () =>
            postJson({
              path: `/documents/${created.id}/unlink`,
              request: unlinkRequest,
              token: owner.token,
            }),
          () =>
            postJson({
              path: `/documents/${created.id}/sync`,
              request: writeRequest,
              token: owner.token,
            }),
        ],
      },
    );
    expect(unlinkResponse?.status).toBe(200);
    expect(writeResponse?.status).toBe(409);
    expect(await writeResponse?.json()).toEqual({
      code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
      error: "Document manifest is stale",
    });

    const [updates, heads] = await Promise.all([
      db
        .select({ id: documentUpdates.id })
        .from(documentUpdates)
        .where(eq(documentUpdates.id, updateId)),
      db
        .select({ manifestHash: accessManifestHeads.manifestHash })
        .from(accessManifestHeads)
        .where(
          and(
            eq(accessManifestHeads.objectKind, "document"),
            eq(accessManifestHeads.objectId, created.id),
          ),
        ),
    ]);
    expect(updates).toHaveLength(0);
    expect(heads).toEqual([
      { manifestHash: unlinkRequest.expectedManifestHash },
    ]);
  },
  concurrencyTimeoutMs,
);
