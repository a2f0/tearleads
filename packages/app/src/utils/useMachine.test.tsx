import { afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useMachine } from "./useMachine";

afterEach(cleanup);

type Run = { readonly id: number } | "idle";

/** Holds one run at a time. */
function transitionRun(state: Run, event: number | "stop"): Run {
  if (event === "stop") return "idle";
  return state === "idle" ? { id: event } : state;
}

test("an event sees what the one before it did, without a render between", () => {
  const { result } = renderHook(() =>
    useMachine<Run, number | "stop">("idle", transitionRun),
  );
  const rendered = result.current;

  act(() => {
    const first = rendered.send(1);
    expect(first).toEqual({ id: 1 });
    expect(rendered.send(2)).toBe(first);
    expect(rendered.current.current).toBe(first);
    expect(rendered.state).toBe("idle");
  });
  expect(result.current.state).toEqual({ id: 1 });
  expect(result.current.send).toBe(rendered.send);
  expect(result.current.current).toBe(rendered.current);
});

test("an event that changes nothing renders nothing", () => {
  let renders = 0;
  const { result } = renderHook(() => {
    renders += 1;
    return useMachine<Run, number | "stop">(() => ({ id: 7 }), transitionRun);
  });
  expect(result.current.state).toEqual({ id: 7 });

  act(() => {
    result.current.send(8);
  });
  expect(renders).toBe(1);
  act(() => {
    result.current.send("stop");
  });
  expect(renders).toBe(2);
  expect(result.current.state).toBe("idle");
});
