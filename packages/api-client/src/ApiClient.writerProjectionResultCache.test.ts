import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  createDocumentSyncRequest,
  createDocumentSyncResponse,
  createDocumentWriterProjectionResponse,
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  summarizeHttpCalls,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import {
  holdProjectionQuery,
  type ProjectionReply,
  seedWriterProjectionCache,
} from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";

type DocumentWriterProjection = ReturnType<
  typeof createDocumentWriterProjectionResponse
>;

/** A projection told apart from the default one by its content-key epoch. */
function projectionAtEpoch(contentKeyEpoch: number) {
  const projection = createDocumentWriterProjectionResponse();
  return {
    ...projection,
    contentKeyBundle: { ...projection.contentKeyBundle, contentKeyEpoch },
  };
}

function readResult(client: ApiClient) {
  return client.getDocumentWriterProjectionResult("document-1", {
    reportErrors: false,
  });
}

function readPlain(client: ApiClient) {
  return client.getDocumentWriterProjection("document-1");
}

/** Starts a result read whose query stays open until `query.release()`. */
async function openResultRead(
  first: ProjectionReply<DocumentWriterProjection>,
  rest = first,
) {
  const query = holdProjectionQuery("document", first, rest);
  const client = new ApiClient(apiBaseUrl);
  const result = readResult(client);
  await query.started;
  return { client, query, result };
}

const queryCall = {
  body: JSON.stringify({ documentIds: ["document-1"] }),
  input: `${apiBaseUrl}/documents/writer-projections/query`,
  method: "POST",
};

testApiClient(
  "writer projection result fetches do not overwrite newer cache entries",
  async () => {
    const staleProjection = createDocumentWriterProjectionResponse();
    const newerProjection = projectionAtEpoch(2);
    const { client, query, result } = await openResultRead(staleProjection);

    seedWriterProjectionCache(
      client,
      "document",
      "document-1",
      Promise.resolve(newerProjection),
    );

    query.release();
    await expect(result).resolves.toEqual({ data: staleProjection, ok: true });
    await expect(readPlain(client)).resolves.toEqual(newerProjection);

    expect(summarizeHttpCalls(query.calls)).toEqual([queryCall]);
  },
);

// A result GET that spans a document sync predates whatever key material the
// sync committed. With no cached projection to compare against, the sync must
// still conservatively invalidate: the pre-sync fetch's success must not be
// cached, and a post-sync result caller must not coalesce onto it.
for (const variant of ["syncDocument", "syncDocumentResult"] as const) {
  testApiClient(
    `a result fetch spanning ${variant} is not cached or adopted afterward`,
    async () => {
      server.use(
        http.post(`${apiBaseUrl}/documents/:documentId/sync`, () =>
          HttpResponse.json(createDocumentSyncResponse()),
        ),
      );
      const staleProjection = createDocumentWriterProjectionResponse();
      const freshProjection = projectionAtEpoch(3);
      const {
        client,
        query,
        result: first,
      } = await openResultRead(staleProjection, freshProjection);

      if (variant === "syncDocument") {
        await client.syncDocument("document-1", createDocumentSyncRequest());
      } else {
        await client.syncDocumentResult(
          "document-1",
          createDocumentSyncRequest(),
          { reportErrors: false },
        );
      }

      const second = readResult(client);
      await expect(second).resolves.toEqual({
        data: freshProjection,
        ok: true,
      });

      query.release();
      await expect(first).resolves.toEqual({ data: staleProjection, ok: true });
      expect(query.calls).toHaveLength(2);

      await expect(readPlain(client)).resolves.toEqual(freshProjection);
      expect(query.calls).toHaveLength(2);
    },
  );
}

testApiClient(
  "post-prime document result callers read the seed, not an older in-flight fetch",
  async () => {
    const staleProjection = createDocumentWriterProjectionResponse();
    const primedProjection = projectionAtEpoch(7);
    const {
      client,
      query,
      result: first,
    } = await openResultRead(staleProjection);

    client.primeDocumentWriterProjection("document-1", primedProjection);

    // The just-authored seed supersedes the in-flight GET for new callers.
    const second = readResult(client);
    await expect(second).resolves.toEqual({ data: primedProjection, ok: true });

    query.release();
    await expect(first).resolves.toEqual({ data: staleProjection, ok: true });

    // The seed survives the older fetch's settle, and no extra GET fired.
    await expect(readPlain(client)).resolves.toEqual(primedProjection);
    expect(query.calls).toHaveLength(1);
  },
);

testApiClient(
  "writer projection result failures do not delete newer cache entries",
  async () => {
    const newerProjection = createDocumentWriterProjectionResponse();
    const { client, query, result } = await openResultRead(() =>
      HttpResponse.json(
        { error: "Document not found" },
        { status: 404, statusText: "Not Found" },
      ),
    );

    seedWriterProjectionCache(
      client,
      "document",
      "document-1",
      Promise.resolve(newerProjection),
    );

    query.release();
    await expect(result).resolves.toMatchObject({ ok: false, status: 404 });
    await expect(readPlain(client)).resolves.toEqual(newerProjection);

    expect(summarizeHttpCalls(query.calls)).toEqual([queryCall]);
  },
);

testApiClient(
  "a deadline-bound head lookup preserves a later public request failure",
  async () => {
    const query = holdProjectionQuery(
      "document",
      createDocumentWriterProjectionResponse(),
      () => new HttpResponse(null, { status: 503 }),
    );
    const client = new ApiClient(apiBaseUrl);
    const entry = {
      method: "POST" as const,
      path: "/documents/writer-projections/query",
    };
    const privateRead = client.getDocumentWriterProjection("document-1", {
      signal: new AbortController().signal,
    });
    try {
      await query.started;
      expect(await readPlain(client)).toBeNull();
      expect(client.getRequestFailure(entry)?.status).toBe(503);
    } finally {
      query.release();
    }
    expect(await privateRead).not.toBeNull();
    expect(client.getRequestFailure(entry)?.status).toBe(503);
  },
);
