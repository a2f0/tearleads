import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  bindDocumentBlobWithChildRewrap,
  stageAndBindDocumentBlob,
} from "../../../../test/helpers/documents/blobRewrapFixtures";
import { buildDocumentLinkRequest } from "../../../../test/helpers/documents/documentLinkMutation";
import {
  countDatabaseStatements,
  postDocumentRoute,
} from "../../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
  registeredRootDocument,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { routeApp } from "../../../routeApp";

test("linking a document with k attachments stays within its statement budget", async () => {
  const { owner, root } = await registeredRoot();
  const child = await createChildContainer({ parent: root, signer: owner });
  const childKek = await kekStateFromContainerResponse(child);

  const linkWithAttachments = async (attachments: number) => {
    const document = await createDocument({ owner, root });
    const blobRewraps = [];
    for (let index = 0; index < attachments; index += 1) {
      const { rewrap } = await bindDocumentBlobWithChildRewrap({
        child,
        childKek,
        document,
        owner,
        root,
        slotId: `slot-${index}`,
        wrapSeed: `child-wrap-${index}`,
      });
      blobRewraps.push(rewrap);
    }
    const link = await buildDocumentLinkRequest({
      child,
      createdDocument: document,
      owner,
      root,
      blobRewraps,
    });
    return countDatabaseStatements(async () => {
      const response = await postDocumentRoute(
        owner.token,
        document.id,
        "link",
        link,
      );
      return { body: await response.text(), status: response.status };
    });
  };

  // Warm the process-wide verification markers the first link records.
  await linkWithAttachments(0);
  const sweep = [];
  for (const attachments of [0, 1, 3]) {
    const linked = await linkWithAttachments(attachments);
    expect(linked.result).toMatchObject({ status: 200 });
    sweep.push(linked.statements);
  }
  // A rewrap persists its targets without selecting them again for a discarded
  // return value. Keep the consumed reconciliation and create read-backs.
  // PostgreSQL logs BEGIN/COMMIT; PGlite uses its native transaction method.
  // Measured 44, 56, and 62 on PGlite.
  const transactionStatements =
    getDefaultApiDatabaseKind() === "postgres" ? 2 : 0;
  expect(sweep).toHaveLength(3);
  expect(sweep[0]).toBeLessThanOrEqual(44 + transactionStatements);
  expect(sweep[1]).toBeLessThanOrEqual(56 + transactionStatements);
  expect(sweep[2]).toBeLessThanOrEqual(62 + transactionStatements);
}, 180_000);

test("a blob download stays within its statement budget", async () => {
  const { created: document, owner, root } = await registeredRootDocument();
  const { blobId } = await stageAndBindDocumentBlob({
    document,
    owner,
    root,
  });
  const download = () =>
    countDatabaseStatements(async () => {
      const response = await routeApp.request(`/blobs/${blobId}/download`, {
        headers: { Authorization: `Bearer ${owner.token}` },
      });
      return { body: await response.text(), status: response.status };
    });
  // Warm the process-wide verification markers the first read records.
  await download();
  const read = await download();
  expect(read.result).toMatchObject({ status: 200 });
  // Measured with PGlite, SQLite, and Postgres: 13 while the blob row was read
  // after access resolved; 12 once it loads with the bindings. PGlite and
  // Postgres now measure 8.
  expect(read.statements).toBeLessThanOrEqual(8);
}, 180_000);
