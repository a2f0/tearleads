import { expect, test } from "bun:test";
import { createMockApiClient } from "./createMockApiClient";
import { createMockRequestFailure } from "./createMockRequestFailure";

test("undefined projection-result overrides use the current derived defaults", async () => {
  const overrides = {};
  Reflect.set(overrides, "getDocumentWriterProjectionResult", undefined);
  Reflect.set(overrides, "getContainerWriterProjectionResult", undefined);
  const client = createMockApiClient(overrides);
  expect(await client.getDocumentWriterProjectionResult("doc")).toMatchObject({
    ok: false,
  });
  expect(
    await client.getContainerWriterProjectionResult("container"),
  ).toMatchObject({ ok: false });
});

test("explicit projection-result overrides remain authoritative", () => {
  const result = async () =>
    createMockRequestFailure({ message: "Explicit failure" });
  const batchQuery = async () => new Map();
  const client = createMockApiClient({
    getContainerWriterProjectionResult: result,
    getDocumentWriterProjectionResult: result,
    queryContainerWriterProjections: batchQuery,
  });
  expect(client.getContainerWriterProjectionResult).toBe(result);
  expect(client.getDocumentWriterProjectionResult).toBe(result);
  expect(client.queryContainerWriterProjections).toBe(batchQuery);
});

test("re-wrapping a mock client rebinds derived batch projections to new stubs", async () => {
  const base = createMockApiClient();
  const seen: string[] = [];
  const patched = createMockApiClient({
    ...base,
    getContainerWriterProjection: async (id) => {
      seen.push(id);
      return null;
    },
  });
  const result = await patched.queryContainerWriterProjections([
    { id: "folder-a" },
  ]);
  expect(seen).toEqual(["folder-a"]);
  expect(result.get("folder-a")).toMatchObject({
    containerId: "folder-a",
    failure: { status: 404 },
  });
});
