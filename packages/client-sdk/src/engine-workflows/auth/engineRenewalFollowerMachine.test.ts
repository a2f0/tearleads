import { expect, test } from "bun:test";
import {
  type EngineRenewalFollowerEvent,
  type EngineRenewalFollowerState,
  type EngineRenewalNeed,
  transitionEngineRenewalFollower,
} from "./engineRenewalFollowerMachine";

const collect: EngineRenewalNeed = {
  kind: "collect",
  token: "stale",
  workflowId: 41,
};
const signIn: EngineRenewalNeed = { kind: "sign-in", token: "stale" };

const run = (
  state: EngineRenewalFollowerState,
  ...events: EngineRenewalFollowerEvent[]
) => events.reduce(transitionEngineRenewalFollower, state);

test("only the work under way can finish", () => {
  const overtaken = run(
    { status: "idle" },
    { need: collect, type: "status-pushed" },
    { need: signIn, type: "status-pushed" },
  );
  expect(overtaken).toEqual({ need: signIn, status: "settling" });
  for (const late of [
    { need: collect, token: "renewed", type: "settled" },
    { need: collect, type: "unsettled" },
    { need: null, type: "status-pushed" },
    { need: { ...signIn }, type: "status-pushed" },
  ] satisfies EngineRenewalFollowerEvent[]) {
    expect(run(overtaken, late)).toBe(overtaken);
  }
});

test("nothing happens after the host stops following", () => {
  const stopped = run({ status: "idle" }, { type: "stopped" });
  expect(run(stopped, { need: signIn, type: "status-pushed" })).toBe(stopped);
});
