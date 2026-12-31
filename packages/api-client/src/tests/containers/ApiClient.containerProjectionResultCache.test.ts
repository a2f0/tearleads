import { expect } from "bun:test";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { createContainerWriterProjectionResponse } from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  createDeferred,
  summarizeHttpCalls,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { expectSeedSupersedesInFlightRead } from "../../../test/helpers/client/laneAndProjectionTestHelpers";
import {
  holdProjectionQuery,
  seedWriterProjectionCache,
} from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";

/** A projection told apart from the default one by its organization id. */
function taggedProjection(tag: string) {
  const projection = createContainerWriterProjectionResponse();
  return {
    ...projection,
    organizationId: `${projection.organizationId}-${tag}`,
  };
}

function readResult(client: ApiClient) {
  return client.getContainerWriterProjectionResult("container-1", {
    reportErrors: false,
  });
}

function readPlain(client: ApiClient) {
  return client.getContainerWriterProjection("container-1");
}

function seedEntry(
  client: ApiClient,
  entry: Promise<ContainerWriterProjectionResponse | null>,
) {
  seedWriterProjectionCache(client, "container", "container-1", entry);
}

/** Starts a result read whose query stays open until `query.release()`. */
async function openResultRead(
  first: ReturnType<typeof createContainerWriterProjectionResponse>,
  rest = first,
) {
  const query = holdProjectionQuery("container", first, rest);
  const client = new ApiClient(apiBaseUrl);
  const result = readResult(client);
  await query.started;
  return { client, query, result };
}

testApiClient(
  "container writer projection result fetches do not overwrite newer cache entries",
  async () => {
    const staleProjection = createContainerWriterProjectionResponse();
    const newerProjection = taggedProjection("newer");
    const { client, query, result } = await openResultRead(staleProjection);

    seedEntry(client, Promise.resolve(newerProjection));

    query.release();
    await expect(result).resolves.toEqual({ data: staleProjection, ok: true });
    await expect(readPlain(client)).resolves.toEqual(newerProjection);

    expect(summarizeHttpCalls(query.calls)).toEqual([
      {
        body: JSON.stringify({ containerIds: ["container-1"] }),
        input: `${apiBaseUrl}/containers/writer-projections/query`,
        method: "POST",
      },
    ]);
  },
);

testApiClient(
  "container writer projection result fetches do not repopulate an entry evicted mid-flight",
  async () => {
    const staleProjection = createContainerWriterProjectionResponse();
    const { client, query, result } = await openResultRead(staleProjection);

    client.evictContainerWriterProjection("container-1");

    query.release();
    await expect(result).resolves.toEqual({ data: staleProjection, ok: true });

    // The eviction wins: the pre-eviction response must not be re-cached, so
    // the next plain read fetches fresh instead of serving the stale value.
    await readPlain(client);
    expect(query.calls).toHaveLength(2);
  },
);

testApiClient(
  "container writer projection result reuses an entry replaced while awaiting a cached miss",
  async () => {
    const newerProjection = createContainerWriterProjectionResponse();
    const query = holdProjectionQuery(
      "container",
      createContainerWriterProjectionResponse(),
    );
    query.release();

    const client = new ApiClient(apiBaseUrl);
    const emptyEntry =
      createDeferred<ContainerWriterProjectionResponse | null>();
    seedEntry(client, emptyEntry.promise);

    const result = readResult(client);
    seedEntry(client, Promise.resolve(newerProjection));
    emptyEntry.resolve(null);

    // The newer entry installed while awaiting the empty one is reused: no
    // fetch fires, and the entry survives instead of being clobbered.
    await expect(result).resolves.toEqual({ data: newerProjection, ok: true });
    await expect(readPlain(client)).resolves.toEqual(newerProjection);
    expect(query.calls).toHaveLength(0);
  },
);

testApiClient(
  "evicting one container leaves another container's coalescing intact",
  async () => {
    const projection = createContainerWriterProjectionResponse();
    const { client, query, result: first } = await openResultRead(projection);

    // An unrelated id's eviction must not unpin container-1's in-flight
    // fetch: a second caller still joins it, and the success still warms the
    // cache afterward.
    client.evictContainerWriterProjection("container-2");

    const second = readResult(client);
    query.release();
    await expect(first).resolves.toEqual({ data: projection, ok: true });
    await expect(second).resolves.toEqual({ data: projection, ok: true });
    expect(query.calls).toHaveLength(1);

    await expect(readPlain(client)).resolves.toEqual(projection);
    expect(query.calls).toHaveLength(1);
  },
);

async function openPairedResultRead(tag: string) {
  const initialProjection = createContainerWriterProjectionResponse();
  const nextProjection = taggedProjection(tag);
  const opened = await openResultRead(initialProjection, nextProjection);
  return { ...opened, initialProjection, nextProjection };
}

testApiClient(
  "container result callers do not adopt an in-flight fetch after eviction",
  async () => {
    const {
      client,
      initialProjection: staleProjection,
      nextProjection: freshProjection,
      query,
      result: first,
    } = await openPairedResultRead("fresh");

    client.evictContainerWriterProjection("container-1");

    // A result caller arriving after the eviction must not coalesce onto the
    // pre-eviction fetch: its answer comes from a fresh request.
    await expect(readResult(client)).resolves.toEqual({
      data: freshProjection,
      ok: true,
    });

    query.release();
    await expect(first).resolves.toEqual({ data: staleProjection, ok: true });
    expect(query.calls).toHaveLength(2);
  },
);

testApiClient(
  "result callers prefer a newly cached plain GET over an older in-flight fetch",
  async () => {
    const {
      client,
      initialProjection: oldProjection,
      nextProjection: newProjection,
      query,
      result: first,
    } = await openPairedResultRead("new");

    // A plain caller runs its own GET, which completes first and populates
    // the cache with newer material than the still-running result fetch.
    await expect(readPlain(client)).resolves.toEqual(newProjection);

    // A result caller arriving now must read that newer cached value instead
    // of joining the older in-flight fetch.
    const third = readResult(client);
    query.release();
    await expect(third).resolves.toEqual({ data: newProjection, ok: true });
    await expect(first).resolves.toEqual({ data: oldProjection, ok: true });

    // The older fetch's settle does not clobber the newer cached entry, and
    // no extra request fired beyond the two real fetches.
    await expect(readPlain(client)).resolves.toEqual(newProjection);
    expect(query.calls).toHaveLength(2);
  },
);

testApiClient(
  "post-prime container result callers read the seed, not an older in-flight fetch",
  async () => {
    const staleProjection = createContainerWriterProjectionResponse();
    const primedProjection = taggedProjection("primed");
    const {
      client,
      query,
      result: first,
    } = await openResultRead(staleProjection);

    client.primeContainerWriterProjection("container-1", primedProjection);

    // The just-authored seed supersedes the in-flight GET for new callers,
    // survives the older fetch's settle, and fires no extra GET.
    await expectSeedSupersedesInFlightRead({
      client,
      first,
      primedProjection,
      query,
      readPlain,
      readResult,
      staleProjection,
    });
  },
);
