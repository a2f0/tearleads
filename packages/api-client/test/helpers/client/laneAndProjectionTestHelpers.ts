import { expect } from "bun:test";
import type { ListContainerParentLanesRequest } from "@tearleads/validators/request";
import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { ApiClient } from "../../../src/ApiClient";
import type { RequestResult } from "../../../src/types";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  createDeferred,
  recordedRoute,
  server,
} from "../apiClientTestHarness";
import {
  encodeSingleContainerProjectionBatch,
  encodeSingleDocumentProjectionBatch,
} from "../writerProjectionWireTestHelpers";

export function emptyLanePage() {
  return {
    hasMore: false,
    items: [] as never[],
    nextWatermark: null,
    tombstones: [] as never[],
  };
}

export function stubDeferredPost(
  path: string,
  reply: () => Response | Promise<Response>,
) {
  const calls: CapturedHttpCall[] = [];
  const started = createDeferred<void>();
  const finish = createDeferred<void>();
  server.use(
    recordedRoute("post", path, calls, async () => {
      if (calls.length === 1) {
        started.resolve();
        await finish.promise;
      }
      return reply();
    }),
  );
  return {
    calls,
    finish: () => finish.resolve(),
    started: started.promise,
  };
}

export async function expectInvalidParentLaneBatch(
  client: ApiClient,
  errors: readonly string[],
  lanes: ListContainerParentLanesRequest["lanes"],
): Promise<void> {
  await expect(client.listContainerParentLanes({ lanes })).resolves.toBeNull();
  expect(errors).toEqual([
    "Invalid response shape for /containers/parent-lanes/query",
  ]);
}

export async function expectSeedSupersedesInFlightRead<
  T extends
    | ContainerWriterProjectionResponse
    | DocumentWriterProjectionResponse,
>(input: {
  readonly client: ApiClient;
  readonly first: Promise<RequestResult<T>>;
  readonly primedProjection: T;
  readonly query: {
    readonly calls: readonly CapturedHttpCall[];
    readonly release: () => void;
  };
  readonly readPlain: (client: ApiClient) => Promise<T | null>;
  readonly readResult: (client: ApiClient) => Promise<RequestResult<T>>;
  readonly staleProjection: T;
}): Promise<void> {
  const second = await input.readResult(input.client);
  expect(second).toEqual({
    data: input.primedProjection,
    ok: true,
  });

  input.query.release();
  expect(await input.first).toEqual({
    data: input.staleProjection,
    ok: true,
  });

  expect(await input.readPlain(input.client)).toEqual(input.primedProjection);
  expect(input.query.calls).toHaveLength(1);
}

export function stubAuthenticatedDownloadDescriptor(
  downloadPath: string,
  descriptor: Record<string, unknown>,
): ApiClient {
  const client = new ApiClient(apiBaseUrl);
  client.setAuthToken("session-secret");
  server.use(
    http.get(downloadPath, ({ request }) => {
      expect(request.headers.get("Authorization")).toBe(
        "Bearer session-secret",
      );
      return HttpResponse.json(descriptor);
    }),
  );
  return client;
}

export async function expectRejectedContainerProjection(
  served: ContainerWriterProjectionResponse,
  requestedId: string,
): Promise<void> {
  server.use(
    http.post(`${apiBaseUrl}/containers/writer-projections/query`, () =>
      HttpResponse.json(encodeSingleContainerProjectionBatch(served)),
    ),
  );
  const client = new ApiClient(apiBaseUrl);
  expect(await client.getContainerWriterProjection(requestedId)).toBeNull();
}

export async function expectRejectedDocumentProjection(
  served: DocumentWriterProjectionResponse,
  requestedId: string,
): Promise<void> {
  server.use(
    http.post(`${apiBaseUrl}/documents/writer-projections/query`, () =>
      HttpResponse.json(encodeSingleDocumentProjectionBatch(served)),
    ),
  );
  const client = new ApiClient(apiBaseUrl);
  expect(await client.getDocumentWriterProjection(requestedId)).toBeNull();
}
