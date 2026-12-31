import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { isDocumentLinkSetMutationResponse } from "@tearleads/validators/response";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  linkDocumentToChild,
  rootDocumentWithChild,
} from "../../../../test/helpers/documents/documentLinkMutation";
import {
  countDatabaseStatements,
  postDocumentRoute,
} from "../../../../test/helpers/documents/routeFixtures";
import { getCurrentAccessManifestHead } from "../../../access/read/accessManifestStore";
import { listDocumentsCurrentlyLinkedToContainers } from "../../../access/read/currentDocumentLinks";

test.each(["link", "unlink"] as const)(
  "%s reuses the rows selected by its unchanged head lock plan",
  async (operation) => {
    const {
      child,
      createdDocument: document,
      owner,
      root,
    } = await rootDocumentWithChild();
    const request =
      operation === "unlink"
        ? await buildDocumentUnlinkRequest({
            child,
            linkedDocument: (
              await linkDocumentToChild({
                child,
                createdDocument: document,
                owner,
                root,
              })
            ).linkedDocument,
            owner,
            root,
          })
        : await buildDocumentLinkRequest({
            child,
            createdDocument: document,
            owner,
            root,
          });
    const { result: response, statements } = await countDatabaseStatements(() =>
      postDocumentRoute(owner.token, document.id, operation, request),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const body: unknown = await response.json();
    if (!isDocumentLinkSetMutationResponse(body)) {
      throw new Error("Expected document link-set mutation response");
    }
    expect(body.id).toBe(document.id);
    expect(body.manifestHash).toBe(request.expectedManifestHash);
    expect(body.targetHash).toBe(request.contentKeyBundle.targetHash);
    expect(
      (await getCurrentAccessManifestHead("document", document.id, db))
        ?.manifestHash,
    ).toBe(request.expectedManifestHash);
    const childMetadataDocumentId = (
      child.accessManifest.state as { readonly metadataDocumentId: string }
    ).metadataDocumentId;
    const expectedLinked = (
      operation === "link"
        ? [childMetadataDocumentId, document.id]
        : [childMetadataDocumentId]
    ).sort();
    expect(
      (
        await listDocumentsCurrentlyLinkedToContainers([child.containerId], db)
      ).sort(),
    ).toEqual(expectedLinked);
    // Preauthorization stops at the first sorted readable target. Measured on
    // PGlite: 44 for a link; for an unlink, 42 when the child sorts first and
    // 43 when the root does, which reads access manifests once more inside
    // the transaction. This is independent of the four head reads removed
    // after the lock frontier.
    const childFirst =
      operation === "unlink" && child.containerId < root.kekState.containerId;
    console.info(
      "locked-head-link-set",
      JSON.stringify({
        childFirst,
        operation,
        statements,
      }),
    );
    expect(statements).toBeLessThanOrEqual(
      (operation === "link" ? 44 : 43 - Number(childFirst)) +
        (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
    );
  },
  30_000,
);
