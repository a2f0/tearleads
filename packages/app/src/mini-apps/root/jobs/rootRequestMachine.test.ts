import { expect, test } from "bun:test";
import {
  INITIAL_ROOT_REQUEST_STATE,
  type RootRequestState,
  rootRequestTransition,
} from "./rootRequestMachine";

test("a lookup loads, refreshes over its data, and keeps it beside a failure", () => {
  let state: RootRequestState<string> = INITIAL_ROOT_REQUEST_STATE;
  state = rootRequestTransition(state, { type: "succeeded", data: "first" });
  expect(state).toEqual({ data: "first", status: "loaded" });
  state = rootRequestTransition(state, { type: "requested" });
  expect(state).toEqual({ data: "first", status: "loading" });
  state = rootRequestTransition(state, { type: "failed", message: "down" });
  expect(state).toEqual({ data: "first", message: "down", status: "failed" });
  state = rootRequestTransition(state, { type: "succeeded", data: "second" });
  expect(state).toEqual({ data: "second", status: "loaded" });
});

test("a first lookup that fails has no data to show", () => {
  expect(
    rootRequestTransition(INITIAL_ROOT_REQUEST_STATE, {
      type: "failed",
      message: "down",
    }),
  ).toEqual({ data: null, message: "down", status: "failed" });
});
