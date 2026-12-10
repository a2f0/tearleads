import { expect, spyOn, test } from "bun:test";
import {
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { createEncryptedColdDocument } from "../../../test/helpers/coldSdkRematerialization";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import {
  queryContainerWriterProjectionRequest,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";

async function counted<T>(work: () => Promise<T>) {
  const counter = { statements: 0 };
  const result = await withDatabaseStatementCounter(counter, work);
  return { result, statements: counter.statements };
}

test("container create and writer projections stay within their statement budgets", async () => {
  const tree = await createOwnedTree(0);
  try {
    const child = await tree.createChild(tree.rootId);
    // Count only the create request, not the SDK reads that prepare it.
    const create = { statements: 0 };
    const request = routeApp.request.bind(routeApp);
    const spy = spyOn(routeApp, "request").mockImplementation(
      (input, init, ...rest) =>
        input === "/containers/with-metadata-document" &&
        init?.method === "POST"
          ? withDatabaseStatementCounter(create, () =>
              request(input, init, ...rest),
            )
          : request(input, init, ...rest),
    );
    let grandchild: string;
    try {
      grandchild = await tree.createChild(child);
    } finally {
      spy.mockRestore();
    }
    const document = await createEncryptedColdDocument({
      containerId: grandchild,
      organizationId: tree.organizationId,
      owner: tree.owner,
    });
    const project = (call: () => Promise<Response>) =>
      counted(async () => {
        const response = await call();
        return { body: await response.text(), status: response.status };
      });
    const queries = {
      document: () =>
        queryDocumentWriterProjectionRequest(
          document.documentId,
          tree.owner.token,
        ),
      grandchild: () =>
        queryContainerWriterProjectionRequest(grandchild, tree.owner.token),
      root: () =>
        queryContainerWriterProjectionRequest(tree.rootId, tree.owner.token),
    };
    // Warm the process-wide verification markers the first projections record.
    for (const query of Object.values(queries)) await project(query);

    const root = await project(queries.root);
    const nested = await project(queries.grandchild);
    const documentProjection = await project(queries.document);
    for (const projection of [root, nested, documentProjection]) {
      expect(projection.result.status).toBe(200);
    }
    // Measured with PGlite / SQLite / Postgres. Create: 52 / 53 / 54 while the
    // metadata reservation ran four reads and each access event was read
    // back; 47 / 48 / 49 after. Root, grandchild, and document projections:
    // 22 / 24 / 24, 40 / 42 / 42, and 51 / 53 / 53 while each epoch row was
    // read twice, manifest history took two reads, and policy evidence
    // re-read the organization state; 19 / 21 / 21, 33 / 35 / 35, and
    // 44 / 46 / 46 after.
    // Acknowledged by hash, so no KEK history read (Postgres 47 -> 46).
    // The composite POST /containers/with-metadata-document create measures 47
    // on PGlite (plus 2 Postgres transaction controls), creating the container
    // and its initial metadata document in one transaction (previously 31 for
    // the removed bare POST /containers route alone).
    const txControls = getDefaultApiDatabaseKind() === "postgres" ? 2 : 0;
    expect(create.statements).toBeLessThanOrEqual(47 + txControls);
    console.info("writer-projections", {
      create: create.statements,
      root: root.statements,
      nested: nested.statements,
      document: documentProjection.statements,
    });
    // Recursive ancestor path CTE, lateral bundle joins, and cached policy
    // envelopes collapse both root and nested projections to 10 on PGlite and
    // document writer projections to 19 (plus 2 Postgres transaction controls);
    // 18 once the document's head, links and observation share one read.
    expect(root.statements).toBeLessThanOrEqual(10 + txControls);
    expect(nested.statements).toBeLessThanOrEqual(10 + txControls);
    expect(documentProjection.statements).toBeLessThanOrEqual(18 + txControls);
  } finally {
    tree.close();
  }
}, 180_000);
