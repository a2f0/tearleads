import { expect, test } from "bun:test";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES } from "@tearleads/validators/util";
import {
  buildDocumentPullSyncRequest,
  createDocumentWithUpdates,
} from "../../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";

// A client isolating the updates a process death left unattributed reads
// each alone, so a later death counts toward the one update it died on.
test("a pull with a page limit of one serves each update on its own page", async () => {
  const { created, owner, signed } = await createDocumentWithUpdates(3);

  const pages: string[][] = [];
  let pullCursor: string | undefined;
  do {
    const response = await postDocumentRoute(
      owner.token,
      created.id,
      "sync",
      buildDocumentPullSyncRequest(created, {
        maxPageUpdates: 1,
        ...(pullCursor === undefined ? {} : { pullCursor }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as DocumentSyncResponse;
    pages.push(body.updates.map(({ id }) => id));
    pullCursor = body.pullPage.nextCursor ?? undefined;
  } while (pullCursor !== undefined);

  expect(pages).toEqual(signed.map(({ updateId }) => [updateId]));
});

test("a page limit above the server's own is refused", async () => {
  const { created, owner } = await createDocumentWithUpdates(3);
  const response = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    buildDocumentPullSyncRequest(created, {
      maxPageUpdates: MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES + 1,
    }),
  );
  expect(response.status).toBe(400);
});
