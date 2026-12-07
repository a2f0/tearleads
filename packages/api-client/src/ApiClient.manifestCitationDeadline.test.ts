import { expect, spyOn } from "bun:test";
import * as tearleadsCrypto from "@tearleads/crypto";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { toServedAccessManifestBundle } from "@tearleads/validators/util";
import { HttpResponse, http } from "msw";
import { createContainerWriterProjectionResponse } from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { signedDirectory } from "../test/helpers/signedDirectory";
import { encodeSingleContainerProjectionBatch } from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";
import { ApiRequestRuntime } from "./apiRequestRuntime";
import {
  MANIFEST_CITATION_DEADLINE_MS,
  type VerifiedManifestCitations,
} from "./verifiedManifestCitations";
import { singleContainerProjectionRead } from "./writerProjectionBatchRequests";

const LEAF = "a".repeat(64);

function projection(): ContainerWriterProjectionResponse {
  const fixture = createContainerWriterProjectionResponse();
  const [leaf] = fixture.path;
  if (!leaf) throw new Error("fixture path missing");
  return { ...fixture, path: [{ ...leaf, manifestHash: LEAF }] };
}

function serve() {
  const hints: Array<KnownProjectionCitationsRequest | undefined> = [];
  server.use(
    http.post(
      `${apiBaseUrl}/containers/writer-projections/query`,
      async ({ request }) => {
        const body = (await request.json()) as {
          readonly knownCitations?: KnownProjectionCitationsRequest;
        };
        const hint = body.knownCitations;
        hints.push(hint);
        return HttpResponse.json(
          encodeSingleContainerProjectionBatch(
            projection(),
            new Set(hint?.manifests),
          ),
        );
      },
    ),
  );
  return hints;
}

/** Settles within `ms`, or reports that it did not. */
function within<T>(promise: Promise<T>, ms: number) {
  return Promise.race([
    promise.then((value) => ({ settled: true as const, value })),
    new Promise<{ settled: false }>((resolve) =>
      setTimeout(() => resolve({ settled: false }), ms),
    ),
  ]);
}

const bound = MANIFEST_CITATION_DEADLINE_MS + 1_000;

testApiClient(
  "a citation source that never answers delays the read by at most its bound",
  async () => {
    const hints = serve();
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations({
      cite: () => new Promise(() => {}),
    });
    const read = await within(
      client.getContainerWriterProjectionResult(projection().containerId, {
        reportErrors: false,
      }),
      bound,
    );
    expect(read).toEqual({
      settled: true,
      value: { ok: true, data: projection() },
    });
    expect(hints).toEqual([undefined]);
  },
);

testApiClient(
  "a citation source that rejects or throws sends the read uncited",
  async () => {
    const hints = serve();
    const client = new ApiClient(apiBaseUrl);
    const sources: VerifiedManifestCitations[] = [
      { cite: async () => Promise.reject(new Error("storage failed")) },
      {
        cite: () => {
          throw new Error("storage failed synchronously");
        },
      },
    ];
    for (const source of sources) {
      client.setVerifiedManifestCitations(source);
      client.clearWriterProjectionCaches();
      expect(
        await client.getContainerWriterProjection(projection().containerId),
      ).toEqual(projection());
    }
    expect(hints).toEqual([undefined, undefined]);
  },
);

testApiClient(
  "a citation answer after the bound cannot change the read already sent",
  async () => {
    const hints = serve();
    const late = createDeferred<void>();
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations({
      cite: async () => {
        await late.promise;
        return [projection().path[0]].flatMap((bundle) =>
          bundle ? [toServedAccessManifestBundle(bundle)] : [],
        );
      },
    });
    const read = await within(
      client.getContainerWriterProjection(projection().containerId),
      bound,
    );
    late.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(read).toEqual({ settled: true, value: projection() });
    expect(hints).toEqual([undefined]);
  },
);

testApiClient(
  "aborting while citations load cancels the read without a request",
  async () => {
    const hints = serve();
    const citing = createDeferred<void>();
    const runtime = new ApiRequestRuntime(apiBaseUrl);
    const controller = new AbortController();
    const pending = singleContainerProjectionRead(
      runtime,
      {
        cite: () => {
          citing.resolve();
          return new Promise(() => {});
        },
      },
      { id: projection().containerId },
      { reportErrors: false, signal: controller.signal },
    );
    await citing.promise;
    controller.abort();
    expect(await within(pending, MANIFEST_CITATION_DEADLINE_MS / 2)).toEqual({
      settled: true,
      value: expect.objectContaining({ kind: "cancelled", ok: false }),
    });
    expect(hints).toEqual([]);
  },
);

// Everything a citation's preparation hashes is hashed by `@tearleads/core`
// before the call that asks for it returns, so no digest can be slow. What
// can stall is the preparation itself, and that is what the bound is for.
testApiClient(
  "a slow citation preparation stays within the citation bound and its abort",
  async () => {
    const hints = serve();
    const directory = await signedDirectory("directory-v1");
    const held = {
      directoryState: directory.state,
      directoryPayload: directory.payload,
    };
    let preparing = createDeferred<void>();
    const preparation = spyOn(
      tearleadsCrypto,
      "prepareHeldProjectionCitations",
    ).mockImplementation(() => {
      preparing.resolve();
      return new Promise(() => {});
    });
    try {
      const client = new ApiClient(apiBaseUrl);
      client.setVerifiedManifestCitations({ cite: async () => [held] });
      expect(
        await within(
          client.getContainerWriterProjectionResult(projection().containerId, {
            reportErrors: false,
          }),
          bound,
        ),
      ).toEqual({
        settled: true,
        value: { ok: true, data: projection() },
      });
      // The read above waited on the preparation, which is what bounded it.
      expect(preparation).toHaveBeenCalledTimes(1);
      preparing = createDeferred<void>();
      const runtime = new ApiRequestRuntime(apiBaseUrl);
      const controller = new AbortController();
      const pending = singleContainerProjectionRead(
        runtime,
        { cite: async () => [held] },
        { id: projection().containerId },
        { reportErrors: false, signal: controller.signal },
      );
      // Abort only once this read is itself stalled in preparation.
      await preparing.promise;
      controller.abort();
      expect(await within(pending, MANIFEST_CITATION_DEADLINE_MS / 2)).toEqual({
        settled: true,
        value: expect.objectContaining({ kind: "cancelled", ok: false }),
      });
      expect(hints).toEqual([undefined]);
    } finally {
      preparation.mockRestore();
    }
  },
);
