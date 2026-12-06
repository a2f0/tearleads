import { afterEach, expect, test } from "bun:test";
import { createContinuityAssetFetcher } from "./continuityAssetFetcher";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("createContinuityAssetFetcher caches defensive copies per run and normalizes URLs", async () => {
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requestedUrls.push(String(input));
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  }) as unknown as typeof fetch;

  const reader = createContinuityAssetFetcher("/continuity/");
  const first = await reader("manifest.json");
  first[0] = 99;
  const second = await reader("manifest.json");
  const nested = await reader("/tearleads/seed.json");

  expect(second).not.toBe(first);
  expect(Array.from(second)).toEqual([1, 2, 3]);
  expect(Array.from(nested)).toEqual([1, 2, 3]);
  expect(requestedUrls).toEqual([
    "/continuity/manifest.json",
    "/continuity/tearleads/seed.json",
  ]);
});

test("createContinuityAssetFetcher fails on non-OK HTTP responses and aborts cleanly", async () => {
  globalThis.fetch = (async () =>
    new Response("missing", { status: 404 })) as unknown as typeof fetch;

  const reader = createContinuityAssetFetcher("/continuity");
  await expect(reader("manifest.json")).rejects.toThrow("HTTP 404");

  const controller = new AbortController();
  controller.abort();
  const abortedReader = createContinuityAssetFetcher(
    "/continuity",
    controller.signal,
  );
  await expect(abortedReader("manifest.json")).rejects.toThrow(
    "Seeding was cancelled.",
  );
});
