import { expect, test } from "bun:test";
import { transitionContainerViewResource } from "./containerViewResourceMachine";

test("replacement requests ignore old success/failure and retain terminal states", () => {
  const identity = {};
  const first = {};
  const second = {};
  const loading = transitionContainerViewResource<string>(
    { status: "loading", request: first, identity },
    { type: "start", request: second, identity },
  );
  expect(
    transitionContainerViewResource(loading, {
      type: "loaded",
      request: first,
      value: "old",
    }),
  ).toBe(loading);
  expect(
    transitionContainerViewResource(loading, {
      type: "failed",
      request: first,
      error: "old",
    }),
  ).toBe(loading);
  const ready = transitionContainerViewResource(loading, {
    type: "loaded",
    request: second,
    value: "new",
  });
  expect(ready).toEqual({
    status: "ready",
    request: second,
    identity,
    value: "new",
  });
  expect(
    transitionContainerViewResource(ready, {
      type: "failed",
      request: second,
      error: "late",
    }),
  ).toBe(ready);
});

test("same-identity refresh retains loaded value and new identity resets to loading", () => {
  const firstIdentity = {};
  const secondIdentity = {};
  const req1 = {};
  const req2 = {};
  const req3 = {};
  const ready = transitionContainerViewResource<string>(
    { status: "loading", request: req1, identity: firstIdentity },
    { type: "loaded", request: req1, value: "v1" },
  );
  const refreshing = transitionContainerViewResource(ready, {
    type: "start",
    request: req2,
    identity: firstIdentity,
  });
  expect(refreshing).toEqual({
    status: "refreshing",
    request: req2,
    identity: firstIdentity,
    value: "v1",
  });
  const switched = transitionContainerViewResource(refreshing, {
    type: "start",
    request: req3,
    identity: secondIdentity,
  });
  expect(switched).toEqual({
    status: "loading",
    request: req3,
    identity: secondIdentity,
  });
});
