import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import {
  HighlightedTextSpans,
  scrollContainerToActiveFindMatch,
} from "./HighlightedTextContent";
import { findTextMatches } from "./textMatchRanges";

afterEach(cleanup);

/** An editor and its mirror, where the match at `activeIndex` is active. */
function renderMirror(text: string, query: string, activeIndex: number) {
  const { matches } = findTextMatches(text, query);
  const view = render(
    <div>
      <div data-testid="editor" />
      <div data-testid="mirror">
        <HighlightedTextSpans
          activeIndex={activeIndex}
          matches={matches}
          text={text}
        />
      </div>
    </div>,
  );
  const mirror = view.getByTestId("mirror");
  const activeMark = mirror.querySelector<HTMLElement>(
    '[data-find-active="true"]',
  );
  if (!activeMark) {
    throw new Error("No match is active");
  }
  return { activeMark, editor: view.getByTestId("editor"), mirror };
}

function setLayout(element: HTMLElement, layout: Record<string, number>) {
  for (const [property, value] of Object.entries(layout)) {
    Object.defineProperty(element, property, { value });
  }
}

test("centers scrollTop and syncs mirror when the editor scrolls internally", () => {
  const { activeMark, editor, mirror } = renderMirror(
    "alpha beta alpha",
    "alpha",
    1,
  );
  setLayout(editor, { clientHeight: 200, scrollHeight: 600 });
  setLayout(activeMark, { offsetHeight: 20, offsetTop: 350 });

  expect(scrollContainerToActiveFindMatch(editor, mirror, mirror)).toBe(true);
  expect(editor.scrollTop).toBe(260);
  expect(mirror.scrollTop).toBe(260);
});

test("falls back to scrollIntoView on the active mark when an outer pane owns scrolling", () => {
  const { activeMark, editor, mirror } = renderMirror("one two one", "one", 0);
  setLayout(editor, { clientHeight: 120, scrollHeight: 120 });
  const scrollCalls: unknown[] = [];
  activeMark.scrollIntoView = (arg) => {
    scrollCalls.push(arg);
  };

  expect(scrollContainerToActiveFindMatch(editor, mirror, mirror)).toBe(true);
  expect(scrollCalls).toEqual([{ block: "nearest", inline: "nearest" }]);
});
