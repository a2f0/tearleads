import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import {
  HighlightedTextSpans,
  scrollContainerToActiveFindMatch,
} from "./HighlightedTextContent";
import { findTextMatches } from "./textMatchRanges";

afterEach(cleanup);

test("centers scrollTop and syncs mirror when the editor scrolls internally", () => {
  const text = "alpha beta alpha";
  const { matches } = findTextMatches(text, "alpha");
  const view = render(
    <div>
      <div data-testid="editor" />
      <div data-testid="mirror">
        <HighlightedTextSpans activeIndex={1} matches={matches} text={text} />
      </div>
    </div>,
  );

  const editor = view.getByTestId("editor");
  const mirror = view.getByTestId("mirror");
  const activeMark = mirror.querySelector<HTMLElement>(
    '[data-find-active="true"]',
  );
  expect(activeMark).not.toBeNull();
  if (!activeMark) {
    return;
  }

  Object.defineProperty(editor, "scrollHeight", { value: 600 });
  Object.defineProperty(editor, "clientHeight", { value: 200 });
  Object.defineProperty(activeMark, "offsetTop", { value: 350 });
  Object.defineProperty(activeMark, "offsetHeight", { value: 20 });

  expect(scrollContainerToActiveFindMatch(editor, mirror, mirror)).toBe(true);
  expect(editor.scrollTop).toBe(260);
  expect(mirror.scrollTop).toBe(260);
});

test("falls back to scrollIntoView on the active mark when an outer pane owns scrolling", () => {
  const text = "one two one";
  const { matches } = findTextMatches(text, "one");
  const view = render(
    <div>
      <div data-testid="editor" />
      <div data-testid="mirror">
        <HighlightedTextSpans activeIndex={0} matches={matches} text={text} />
      </div>
    </div>,
  );

  const editor = view.getByTestId("editor");
  const mirror = view.getByTestId("mirror");
  const activeMark = mirror.querySelector<HTMLElement>(
    '[data-find-active="true"]',
  );
  expect(activeMark).not.toBeNull();
  if (!activeMark) {
    return;
  }

  Object.defineProperty(editor, "scrollHeight", { value: 120 });
  Object.defineProperty(editor, "clientHeight", { value: 120 });
  const scrollCalls: unknown[] = [];
  activeMark.scrollIntoView = (arg) => {
    scrollCalls.push(arg);
  };

  expect(scrollContainerToActiveFindMatch(editor, mirror, mirror)).toBe(true);
  expect(scrollCalls).toEqual([{ block: "nearest", inline: "nearest" }]);
});
