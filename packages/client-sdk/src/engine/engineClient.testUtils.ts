import { expect } from "bun:test";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/protocol/coLocatedRustEngineProtocol";

/** An API answer of `body`. */
export function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}

/** What the API answers to a first crawl of an account with nothing in it. */
export const EMPTY_ROOT_LANE = {
  results: [
    {
      laneId: "root",
      page: {
        hasMore: false,
        items: [],
        nextWatermark: null,
        tombstones: [],
      },
    },
  ],
};

/** Expects the worker to take each of `valid` and refuse each of `invalid`. */
export function expectRequestChecks(requests: {
  readonly invalid: ReadonlyArray<unknown>;
  readonly valid: ReadonlyArray<unknown>;
}): void {
  for (const request of requests.valid) {
    expect(isCoLocatedRustEngineRequest(request)).toBe(true);
  }
  for (const request of requests.invalid) {
    expect(isCoLocatedRustEngineRequest(request)).toBe(false);
  }
}
