import { expect, spyOn, test } from "bun:test";
import { render } from "@testing-library/react";
import { undoAfterEach } from "../../test/helpers/undoAfterEach";

const undone: string[] = [];
const target = { read: () => "real" };
const undo = undoAfterEach();

test("a test leaves a spy, a function and a rendered page behind", () => {
  render(<p>left behind</p>);
  undo.push(
    spyOn(target, "read").mockReturnValue("first"),
    spyOn(target, "read").mockReturnValue("second"),
    () => {
      undone.push(`older, page: ${document.body.textContent}`);
    },
    async () => {
      await Promise.resolve();
      undone.push("newer");
    },
  );
  expect(target.read()).toBe("second");
});

test("the next test finds them undone, the newest first and after the page", () => {
  expect(target.read()).toBe("real");
  expect(undone).toEqual(["newer", "older, page: "]);
});
