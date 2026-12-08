import { expect, test } from "bun:test";
import type { KeyingRefusal, SignatureObligation } from "@tearleads/core";
import {
  type PageRunEvent,
  type PageWalkState,
  pageWalkTransition,
  startPageWalk,
} from "./principalPolicyHistoryPageWalkMachine";

const refusal = (message: string): KeyingRefusal =>
  ({ message }) as KeyingRefusal;
const obligation = (byte: number): SignatureObligation =>
  ({ signature: new Uint8Array([byte]) }) as SignatureObligation;

const node = (hash: string) => ({ hash, leftHash: "l", rightHash: "r" });
const accepted = (byte: number, nodes: string[]): PageRunEvent => ({
  type: "accepted",
  entries: [],
  signerBundles: [`bundle-${byte}`],
  obligations: [obligation(byte)],
  index: {
    frontier: [`f${byte}`],
    rootHash: `r${byte}`,
    nodes: nodes.map(node),
  },
});
const unsigned = (message: string): PageRunEvent => ({
  type: "unsigned",
  refusal: refusal(message),
});
const behind = (message: string, byte: number): PageRunEvent => ({
  type: "refusedAfterSignatures",
  refusal: refusal(message),
  obligations: [obligation(byte)],
});

function walk(...events: PageRunEvent[]): PageWalkState {
  return events.reduce(
    pageWalkTransition,
    startPageWalk({ frontier: [], rootHash: null, nodes: [] }),
  );
}

const signed = (state: PageWalkState) =>
  state.status === "unsigned"
    ? null
    : state.obligations.map(({ signature }) => signature[0]);

test("accepted runs add up to the page, each index node once", () => {
  const state = walk(accepted(1, ["a", "b"]), accepted(2, ["b", "c"]));
  if (state.status !== "accepting") throw new Error(state.status);
  expect(state.signerBundles).toEqual(["bundle-1", "bundle-2"]);
  expect(signed(state)).toEqual([1, 2]);
  expect(state.index).toEqual({
    frontier: ["f2"],
    rootHash: "r2",
    nodes: ["a", "b", "c"].map(node),
  });
  // A walk that keeps no index never gains one.
  const none = pageWalkTransition(startPageWalk(null), accepted(1, ["a"]));
  expect(none.status === "accepting" && none.index).toBeNull();
});

test("a refusal behind the signatures is held with every run's signatures", () => {
  const state = walk(
    accepted(1, []),
    behind("first", 2),
    accepted(3, []),
    behind("second", 4),
  );
  expect(state.status).toBe("afterSignatures");
  expect(state.status === "afterSignatures" && state.refusal.message).toBe(
    "first",
  );
  expect(signed(state)).toEqual([1, 2, 3, 4]);
});

test("a state that cannot be checked comes first and ends the walk's signatures", () => {
  for (const events of [
    [accepted(1, []), unsigned("first"), accepted(2, []), unsigned("second")],
    [behind("behind", 1), unsigned("first"), behind("later", 2)],
    [unsigned("first"), behind("behind", 1), accepted(2, [])],
  ]) {
    const state = walk(...events);
    expect(state).toEqual({ status: "unsigned", refusal: refusal("first") });
  }
});
