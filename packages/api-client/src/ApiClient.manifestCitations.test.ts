import { expect, spyOn } from "bun:test";
import { computeContainerKekLevelDigest } from "@tearleads/crypto";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import {
  type ContainerWriterProjectionResponse,
  containerKekWireLevel,
  type DecodedContainerWriterProjectionBatchItem,
  type QueryContainerWriterProjectionsWireResponse,
  rejectDecodedProjection,
} from "@tearleads/validators/response";
import { toServedAccessManifestBundle } from "@tearleads/validators/util";
import { HttpResponse, http } from "msw";
import { createContainerWriterProjectionResponse } from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { encodeSingleContainerProjectionBatch } from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";
import { ApiRequestRuntime } from "./apiRequestRuntime";
import { containerWriterProjectionsBatch } from "./routes/writerProjections";
import type { VerifiedManifestCitations } from "./verifiedManifestCitations";
import { singleContainerProjectionRead } from "./writerProjectionBatchRequests";

const LEAF = "a".repeat(64);
const GENESIS = "b".repeat(64);

function projection(): ContainerWriterProjectionResponse {
  const fixture = createContainerWriterProjectionResponse();
  const [kek] = fixture.containerKeks;
  const [leaf] = fixture.path;
  if (!kek || !leaf) throw new Error("fixture path missing");
  return {
    ...fixture,
    path: [{ ...leaf, manifestHash: LEAF }],
    containerKeks: [
      {
        ...kek,
        containerManifestHistory: [
          {
            ...leaf,
            manifest: { ...leaf.manifest, epoch: 0 },
            manifestHash: GENESIS,
            state: { ...leaf.state, epoch: 0 },
          },
        ],
      },
    ],
  };
}

function held(...hashes: string[]): VerifiedManifestCitations {
  const bundles = new Map(
    [
      projection().path[0],
      projection().containerKeks[0]?.containerManifestHistory[0],
    ].flatMap((bundle) =>
      // The device holds bundles as served: their state leaves off what the
      // signed bytes name, which a refill restores.
      bundle
        ? [[bundle.manifestHash, toServedAccessManifestBundle(bundle)] as const]
        : [],
    ),
  );
  return {
    cite: async () =>
      hashes.flatMap((hash) => {
        const bundle = bundles.get(hash);
        return bundle ? [bundle] : [];
      }),
  };
}

async function readKnownCitations(
  request: Request,
): Promise<KnownProjectionCitationsRequest | undefined> {
  const body = (await request.json()) as {
    readonly knownCitations?: KnownProjectionCitationsRequest;
  };
  return body.knownCitations;
}

function serve(omit: (known: ReadonlySet<string>) => ReadonlySet<string>) {
  const hints: Array<KnownProjectionCitationsRequest | undefined> = [];
  server.use(
    http.post(
      `${apiBaseUrl}/containers/writer-projections/query`,
      async ({ request }) => {
        const knownCitations = await readKnownCitations(request);
        hints.push(knownCitations);
        const known = new Set(knownCitations?.manifests);
        return HttpResponse.json(
          encodeSingleContainerProjectionBatch(projection(), omit(known)),
        );
      },
    ),
  );
  return hints;
}

testApiClient(
  "a read cites held bundles and rebuilds the positions the API omitted",
  async () => {
    const hints = serve((known) => known);
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(held(LEAF, GENESIS));
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    expect(hints).toEqual([{ manifests: [LEAF, GENESIS] }]);
  },
);

testApiClient(
  "a response the cited bytes cannot rebuild refetches once, complete",
  async () => {
    // A server that omits a manifest the request never cited.
    const hints = serve((known) =>
      known.size > 0 ? new Set([...known, GENESIS]) : known,
    );
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(held(LEAF));
    const reported: string[] = [];
    client.setOnError((message) => reported.push(message));
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    expect(hints).toEqual([{ manifests: [LEAF] }, undefined]);
    expect(reported).toEqual([]);
  },
);

testApiClient(
  "a failing citation source or a caller's own headers send no hints",
  async () => {
    const hints = serve((known) => known);
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations({
      cite: async () => {
        throw new Error("storage unavailable");
      },
    });
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    client.setVerifiedManifestCitations(held(LEAF));
    expect(
      await client.getContainerWriterProjectionResult(
        projection().containerId,
        { headers: { "x-caller": "1" }, reportErrors: false },
      ),
    ).toEqual({ ok: true, data: projection() });
    client.setVerifiedManifestCitations(null);
    client.clearWriterProjectionCaches();
    await client.getContainerWriterProjection(projection().containerId);
    expect(hints).toEqual([undefined, undefined, undefined]);
  },
);

function recordAuthorizedHints() {
  const seen: {
    authorization: string | null;
    hint: KnownProjectionCitationsRequest | undefined;
  }[] = [];
  server.use(
    http.post(
      `${apiBaseUrl}/containers/writer-projections/query`,
      async ({ request }) => {
        const hint = await readKnownCitations(request);
        seen.push({
          authorization: request.headers.get("authorization"),
          hint,
        });
        return HttpResponse.json(
          encodeSingleContainerProjectionBatch(
            projection(),
            new Set(hint?.manifests),
          ),
        );
      },
    ),
  );
  return seen;
}

testApiClient(
  "an account switch while citations load sends no hint under the new identity",
  async () => {
    const seen = recordAuthorizedHints();
    const citing = createDeferred<void>();
    const release = createDeferred<void>();
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("first-user");
    const { cite } = held(LEAF);
    client.setVerifiedManifestCitations({
      cite: async (target) => {
        citing.resolve();
        await release.promise;
        return cite(target);
      },
    });
    const read = client.getContainerWriterProjectionResult(
      projection().containerId,
      { reportErrors: false },
    );
    await citing.promise;
    client.setAuthToken("second-user");
    release.resolve();
    expect(await read).toMatchObject({ kind: "cancelled", ok: false });
    expect(seen).toEqual([]);
  },
);

testApiClient(
  "an account switch before the complete refetch cancels it",
  async () => {
    const seen: Array<{
      authorization: string | null;
      knownCitations: KnownProjectionCitationsRequest | undefined;
    }> = [];
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          seen.push({
            authorization: request.headers.get("authorization"),
            knownCitations: await readKnownCitations(request),
          });
          // Omits a manifest the request never cited: a rebuild gap.
          return HttpResponse.json(
            encodeSingleContainerProjectionBatch(
              projection(),
              new Set([LEAF, GENESIS]),
            ),
          );
        },
      ),
    );
    const runtime = new ApiRequestRuntime(apiBaseUrl);
    runtime.setAuthToken("first-user");
    const originalIsResponseFor = containerWriterProjectionsBatch.isResponseFor;
    // The unusable answer arrives; the account changes before the refetch.
    const validatorSpy = spyOn(
      containerWriterProjectionsBatch,
      "isResponseFor",
    ).mockImplementation((ids) => {
      const validate = originalIsResponseFor(ids);
      return (
        value,
      ): value is readonly DecodedContainerWriterProjectionBatchItem[] => {
        const ok = validate(value);
        if (!ok) runtime.setAuthToken("second-user");
        return ok;
      };
    });
    try {
      const result = await singleContainerProjectionRead(
        runtime,
        held(LEAF),
        { id: projection().containerId },
        { reportErrors: false },
      );
      expect(result).toMatchObject({ kind: "cancelled", ok: false });
      expect(seen).toEqual([
        {
          authorization: "Bearer first-user",
          knownCitations: { manifests: [LEAF] },
        },
      ]);
    } finally {
      validatorSpy.mockRestore();
    }
  },
);

function serveLevels(
  stub: (
    wire: QueryContainerWriterProjectionsWireResponse,
    kekLevels: readonly string[],
  ) => QueryContainerWriterProjectionsWireResponse,
) {
  const hints: Array<KnownProjectionCitationsRequest | undefined> = [];
  server.use(
    http.post(
      `${apiBaseUrl}/containers/writer-projections/query`,
      async ({ request }) => {
        const knownCitations = await readKnownCitations(request);
        hints.push(knownCitations);
        const digest = await computeContainerKekLevelDigest(
          containerKekWireLevel(projection().containerKeks[0] ?? never()),
        );
        const wire = encodeSingleContainerProjectionBatch(
          projection(),
          new Set(knownCitations?.manifests),
          (kek) =>
            digest !== null &&
            knownCitations?.kekLevels?.includes(digest) &&
            kek.containerId === projection().containerId
              ? digest
              : null,
        );
        return HttpResponse.json(stub(wire, knownCitations?.kekLevels ?? []));
      },
    ),
  );
  return hints;
}

function never(): never {
  throw new Error("fixture KEK missing");
}

function heldLevel(): VerifiedManifestCitations {
  const level = containerKekWireLevel(projection().containerKeks[0] ?? never());
  return { cite: async () => [level] };
}

testApiClient(
  "a held KEK level is cited by digest and refilled before validation",
  async () => {
    const hints = serveLevels((wire) => wire);
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(heldLevel());
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    const digest = await computeContainerKekLevelDigest(
      containerKekWireLevel(projection().containerKeks[0] ?? never()),
    );
    expect(hints).toEqual([{ kekLevels: [digest ?? never()] }]);
  },
);

type BatchContainerKeks = Extract<
  QueryContainerWriterProjectionsWireResponse["results"][number],
  { readonly projection: unknown }
>["projection"]["containerKeks"];

function withStubbedKeks(
  wire: QueryContainerWriterProjectionsWireResponse,
  mapKeks: (keks: BatchContainerKeks) => BatchContainerKeks,
  keepBundleHash?: string,
): QueryContainerWriterProjectionsWireResponse {
  const results = wire.results.map((item) =>
    "projection" in item
      ? {
          ...item,
          projection: {
            ...item.projection,
            containerKeks: mapKeks(item.projection.containerKeks),
          },
        }
      : item,
  );
  const bundles =
    keepBundleHash === undefined
      ? wire.bundles
      : Object.fromEntries(
          Object.entries(wire.bundles).filter(
            ([hash]) => hash === keepBundleHash,
          ),
        );
  return { ...wire, bundles, results };
}

testApiClient(
  "a level stub with an updated manifest history refills from held bytes without refetching",
  async () => {
    const hints = serveLevels((wire, kekLevels) =>
      kekLevels.length === 0
        ? wire
        : withStubbedKeks(
            wire,
            (keks) =>
              keks.map(() => ({
                levelDigest: kekLevels[0] ?? never(),
                containerManifestHistory: [LEAF],
              })),
            LEAF,
          ),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(heldLevel());
    const expected = projection();
    expected.containerKeks[0] = {
      ...(expected.containerKeks[0] ?? never()),
      containerManifestHistory: [expected.path[0] ?? never()],
    };
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(expected);
    expect(hints).toHaveLength(1);
  },
);

testApiClient(
  "a level stub whose cited manifest bundle is missing refetches once, complete",
  async () => {
    // The stub cites GENESIS in its manifest history, but omits GENESIS from bundles.
    const hints = serveLevels((wire, kekLevels) =>
      kekLevels.length === 0
        ? wire
        : withStubbedKeks(
            wire,
            (keks) =>
              keks.map(() => ({
                levelDigest: kekLevels[0] ?? never(),
                containerManifestHistory: [GENESIS],
              })),
            LEAF,
          ),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(heldLevel());
    const reported: string[] = [];
    client.setOnError((message) => reported.push(message));
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    expect(hints).toHaveLength(2);
    expect(hints[1]).toBeUndefined();
    expect(reported).toEqual([]);
  },
);

testApiClient(
  "a level stub for a digest the request never cited refetches",
  async () => {
    const hints = serveLevels((wire, kekLevels) =>
      kekLevels.length === 0
        ? wire
        : withStubbedKeks(wire, (keks) =>
            keks.map((kek) => ({
              levelDigest: "c".repeat(64),
              containerManifestHistory: kek.containerManifestHistory,
            })),
          ),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(heldLevel());
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    expect(hints[1]).toBeUndefined();
  },
);

testApiClient(
  "a held level whose bytes do not match is never cited",
  async () => {
    const hints = serveLevels((wire) => wire);
    const client = new ApiClient(apiBaseUrl);
    const level = containerKekWireLevel(
      projection().containerKeks[0] ?? never(),
    );
    // Not a KEK level: a source cannot pass arbitrary bytes as one.
    client.setVerifiedManifestCitations({
      cite: async () => [{ ...level, wraps: [] }],
    });
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    expect(hints).toEqual([undefined]);
  },
);

testApiClient(
  "a projection a verifier refused is read again instead of served from cache",
  async () => {
    const hints = serve((known) => known);
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(held(LEAF));
    const first = await client.getContainerWriterProjection(
      projection().containerId,
    );
    if (!first) throw new Error("projection did not load");
    // Cached: the same read is answered without a request.
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toBe(first);
    expect(hints).toEqual([{ manifests: [LEAF] }]);
    // The verifier refused it after it took held bundles; the store dropped
    // the cited rows, so the next read cites nothing and fetches them.
    rejectDecodedProjection(first);
    client.setVerifiedManifestCitations(held());
    expect(
      await client.getContainerWriterProjection(projection().containerId),
    ).toEqual(projection());
    expect(hints).toEqual([{ manifests: [LEAF] }, undefined]);
  },
);
