import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { render } from "@testing-library/react";
import { undoAfterEach, undoAll } from "../../test/helpers/undoAfterEach";

test("spies and functions are undone, the newest first", async () => {
  const target = { read: () => "real" };
  const seen: string[] = [];
  const undo = undoAll([
    spyOn(target, "read").mockReturnValue("first"),
    spyOn(target, "read").mockReturnValue("second"),
    () => {
      seen.push(`older: ${target.read()}`);
    },
    async () => {
      await Promise.resolve();
      seen.push(`newer: ${target.read()}`);
    },
  ]);
  await undo;
  expect(seen).toEqual(["newer: second", "older: second"]);
  expect(target.read()).toBe("real");
});

test("a step that fails is reported after the others have run", async () => {
  const seen: string[] = [];
  const failure = new Error("stuck");
  const undo = undoAll([
    () => {
      seen.push("oldest");
    },
    () => Promise.reject(failure),
    () => {
      throw failure;
    },
    () => {
      seen.push("newest");
    },
  ]);
  const error = await undo.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AggregateError);
  expect(error).toHaveProperty("errors", [failure, failure]);
  expect(seen).toEqual(["newest", "oldest"]);
});

describe("after a test", () => {
  const seen: string[] = [];
  const undo = undoAfterEach();

  afterAll(() => {
    expect(seen).toEqual(["page: "]);
  });

  test("the page is unmounted before the rest is undone", () => {
    render(<p>left behind</p>);
    undo.push(() => {
      seen.push(`page: ${document.body.textContent}`);
    });
    expect(document.body.textContent).toBe("left behind");
  });
});
