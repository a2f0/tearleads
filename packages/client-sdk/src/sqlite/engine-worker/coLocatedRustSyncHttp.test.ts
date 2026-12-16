import { expect, test } from "bun:test";
import { executeBoundedSyncHttpFetch } from "./coLocatedRustSyncHttp";

/** Fetches through a limit of four bytes, with a timeout the test fires. */
function fetchWithFourByteLimit(
  respond: (fireTimeout: () => void) => Response,
) {
  let fireTimeout = () => {};
  return executeBoundedSyncHttpFetch({
    clearTimeoutImpl: () => {},
    controller: new AbortController(),
    fetchImpl: async () => respond(() => fireTimeout()),
    httpTimeoutMs: 1_000,
    init: {},
    maxBodyBytes: 4,
    onHttpMetric: undefined,
    requestId: 1,
    setTimeoutImpl: (callback) => {
      fireTimeout = callback;
      return setTimeout(() => {}, 0);
    },
    url: "https://api.example.test/v1/sync",
  });
}

test("an oversized response is rejected even when cancelling it fails", async () => {
  const outcome = await fetchWithFourByteLimit(
    (fireTimeout) =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            fireTimeout();
            throw new Error("stream already errored");
          },
          start(controller) {
            controller.enqueue(new Uint8Array(5));
          },
        }),
      ),
  );
  expect(outcome).toEqual({
    message: "HTTP response body (5 bytes) exceeds 4-byte limit",
    ok: false,
    responseRejected: true,
  });
});

test("a response body cut short is a transport failure", async () => {
  const outcome = await fetchWithFourByteLimit(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("connection lost"));
          },
        }),
      ),
  );
  expect(outcome).toEqual({
    message: "connection lost",
    ok: false,
    responseRejected: false,
  });
});
