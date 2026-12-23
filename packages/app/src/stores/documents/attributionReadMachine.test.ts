import { expect, test } from "bun:test";
import {
  type AttributionReadState,
  currentAttributionResult,
  followAttributionRead,
  hasAttributionReadSettled,
  heldAttributionResult,
  startAttributionRead,
  transitionAttributionRead,
} from "./attributionReadMachine";

const scopeA = {};
const scopeB = {};
const NO_PEERS: ReadonlySet<string> = new Set();
function request(scope: object, documentId = "doc") {
  return { coveredPeers: NO_PEERS, documentId, scope };
}

test("a read starts in each scope and after each completed sync, and covers the peers of then", () => {
  const scope = { documentId: "doc-1" };
  const early = { coveredPeers: NO_PEERS, scope, syncing: false };
  const late = { ...early, coveredPeers: new Set(["7"]) };
  const first = startAttributionRead(early);
  expect(first.request).toEqual(request(scope, "doc-1"));

  // What was read earlier does not cover a peer that is only seen later.
  expect(followAttributionRead(first, late)).toBe(first);
  const syncing = followAttributionRead(first, { ...late, syncing: true });
  expect(syncing.request).toBe(first.request);
  const synced = followAttributionRead(syncing, late);
  expect(synced.request).not.toBe(first.request);
  expect(synced.request?.coveredPeers).toBe(late.coveredPeers);
  expect(synced.request?.scope).toBe(scope);

  const other = { documentId: "doc-2" };
  const moved = followAttributionRead(synced, { ...early, scope: other });
  expect(moved.request).toEqual(request(other, "doc-2"));
  const none = followAttributionRead(moved, { ...early, scope: null });
  expect(none.request).toBeNull();
  expect(followAttributionRead(none, { ...early, scope: null })).toBe(none);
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
    transitionAttributionRead(loading, { request: first, type: "failed" }),
  ).toEqual({ previous: null, request: first, status: "unavailable" });
  const unavailableWithPrior = transitionAttributionRead(refreshing, {
    request: refresh,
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
