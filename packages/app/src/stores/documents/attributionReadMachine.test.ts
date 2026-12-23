import { expect, test } from "bun:test";
import { versionOf } from "../../../test/helpers/attributionReads";
import {
  type AttributionReadState,
  currentAttributionResult,
  followAttributionRead,
  hasAttributionReadSettled,
  heldAttributionResult,
  transitionAttributionRead,
} from "./attributionReadMachine";

const scopeA = {};
const scopeB = {};
function request(
  scope: object,
  documentId = "doc",
  version: string | null = null,
) {
  return { documentId, scope, version };
}

const SCOPE = { documentId: "doc-1" };
const EARLIER = versionOf(["7", 5], ["9", 2]);
const LATER = versionOf(["7", 6], ["9", 2]);
const loadingAt = (version: string | null): AttributionReadState<string> => ({
  prior: { kind: "first" },
  request: request(SCOPE, "doc-1", version),
  status: "loading",
});
const readyAt = (version: string | null): AttributionReadState<string> => ({
  request: request(SCOPE, "doc-1", version),
  result: "a",
  status: "ready",
});
const failedAt = (version: string | null): AttributionReadState<string> => ({
  previous: null,
  request: request(SCOPE, "doc-1", version),
  status: "unavailable",
});

test.each([
  { need: EARLIER, state: loadingAt(EARLIER) },
  { need: EARLIER, state: readyAt(EARLIER) },
  { need: EARLIER, state: failedAt(EARLIER) },
  { need: versionOf(["9", 2], ["7", 5]), state: readyAt(EARLIER) },
  { need: null, state: loadingAt(EARLIER) },
  { need: null, state: readyAt(EARLIER) },
  { need: null, state: loadingAt(null) },
  { need: null, state: readyAt(null) },
  { need: null, state: failedAt(null) },
])("a reader stays at a request that answers: %o", ({ need, state }) => {
  if (state.status === "idle") throw new Error("Nothing is requested");
  expect(followAttributionRead(state, SCOPE, need)).toBe(state.request);
});

test.each([
  { need: EARLIER, state: { status: "idle" } as const },
  { need: null, state: { status: "idle" } as const },
  { need: LATER, state: readyAt(EARLIER) },
  { need: LATER, state: loadingAt(EARLIER) },
  { need: EARLIER, state: readyAt(null) },
  { need: versionOf(), state: readyAt(null) },
  // A failed read is tried again once the document changes.
  { need: null, state: failedAt(EARLIER) },
])("a reader needs another request than that of %o", ({ need, state }) => {
  expect(followAttributionRead(state, SCOPE, need)).toEqual(
    request(SCOPE, "doc-1", need),
  );
});

test("a reader needs a new request in another scope, and none without one", () => {
  const other = { documentId: "doc-2" };
  expect(followAttributionRead(readyAt(EARLIER), other, EARLIER)).toEqual(
    request(other, "doc-2", EARLIER),
  );
  expect(followAttributionRead(readyAt(EARLIER), null, EARLIER)).toBeNull();
});

// Exhaustive transition matrix and 8-row refresh table live in
// `cargo test -p tearleads-viewmodels` (`slices/tests_documents.rs`).
// This test covers JS object identity, payload forwarding, and TS selectors.
test("attributionReadMachine adapter forwards request/result payloads and preserves no-op identity", () => {
  const first = request(scopeA, "doc-1");
  const refresh = request(scopeA, "doc-1");
  const other = request(scopeB, "doc-2");

  const loading = transitionAttributionRead<string>(
    { status: "idle" },
    { request: first, type: "request" },
  );
  const ready = transitionAttributionRead(loading, {
    request: first,
    result: "a",
    type: "loaded",
  });
  expect(ready).toEqual({ request: first, result: "a", status: "ready" });

  // Duplicate completion on settled state returns exact same reference.
  expect(
    transitionAttributionRead(ready, {
      request: first,
      result: "late",
      type: "loaded",
    }),
  ).toBe(ready);

  // Same-scope refresh carries prior result; different-scope refresh drops it.
  const refreshing = transitionAttributionRead(ready, {
    request: refresh,
    type: "request",
  });
  expect(refreshing).toEqual({
    prior: { kind: "settled", previous: "a" },
    request: refresh,
    status: "loading",
  });
  expect(
    transitionAttributionRead(ready, { request: other, type: "request" }),
  ).toEqual({ prior: { kind: "first" }, request: other, status: "loading" });

  // Failed from first load yields unavailable(null); failed from refreshing holds previous.
  expect(
    transitionAttributionRead(loading, {
      request: first,
      keepsPrevious: true,
      type: "failed",
    }),
  ).toEqual({ previous: null, request: first, status: "unavailable" });
  // Unless the failure says that it does not count any more.
  expect(
    transitionAttributionRead(refreshing, {
      keepsPrevious: false,
      request: refresh,
      type: "failed",
    }),
  ).toEqual({ previous: null, request: refresh, status: "unavailable" });
  const unavailableWithPrior = transitionAttributionRead(refreshing, {
    request: refresh,
    keepsPrevious: true,
    type: "failed",
  });
  expect(unavailableWithPrior).toEqual({
    previous: "a",
    request: refresh,
    status: "unavailable",
  });
  // Null request resets to idle.
  expect(
    transitionAttributionRead(unavailableWithPrior, {
      request: null,
      type: "request",
    }),
  ).toEqual({ status: "idle" });
});

test("attribution selectors isolate scopes and distinguish current vs held results", () => {
  const own = request(scopeA);
  const sibling = request(scopeA);
  const foreign = request(scopeB);
  const ready: AttributionReadState<string> = {
    request: own,
    result: "a",
    status: "ready",
  };
  const refreshing: AttributionReadState<string> = {
    prior: { kind: "settled", previous: "a" },
    request: own,
    status: "loading",
  };

  expect(currentAttributionResult(ready, own)).toBe("a");
  expect(currentAttributionResult(ready, sibling)).toBeNull();
  expect(currentAttributionResult(refreshing, own)).toBeNull();
  expect(currentAttributionResult(ready, null)).toBeNull();

  expect(heldAttributionResult(ready, own)).toBe("a");
  expect(heldAttributionResult(ready, sibling)).toBe("a");
  expect(heldAttributionResult(refreshing, own)).toBe("a");
  expect(heldAttributionResult(ready, foreign)).toBeNull();
  expect(heldAttributionResult(ready, null)).toBeNull();

  expect(hasAttributionReadSettled({ status: "idle" }, own)).toBe(false);
  expect(hasAttributionReadSettled(ready, null)).toBe(false);
  expect(hasAttributionReadSettled(ready, own)).toBe(true);
  expect(hasAttributionReadSettled(refreshing, own)).toBe(true);
  expect(hasAttributionReadSettled(ready, foreign)).toBe(false);
});
