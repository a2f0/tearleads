import { Fragment, useMemo } from "react";
import { splitTextWithMatches, type TextMatchRange } from "./textMatchRanges";
import "./TextFindHighlight.css";

/**
 * Render `text` with semantic `<mark>` tags around every matched range.
 *
 * When `trailingNewlineSentinel` is true (used in `<textarea>` backdrop
 * mirrors), a trailing newline receives a zero-width space so the mirror's
 * scrollHeight matches the textarea's final blank line.
 */
export function HighlightedTextSpans(params: {
  readonly activeIndex: number;
  readonly matches: ReadonlyArray<TextMatchRange>;
  readonly text: string;
  readonly trailingNewlineSentinel?: boolean | undefined;
}) {
  const {
    activeIndex,
    matches,
    text,
    trailingNewlineSentinel = false,
  } = params;
  const segments = useMemo(
    () => splitTextWithMatches(text, matches, activeIndex),
    [activeIndex, matches, text],
  );
  const needsTrailingSentinel = trailingNewlineSentinel && text.endsWith("\n");

  return (
    <>
      {segments.map((segment) => {
        const key =
          segment.kind === "plain"
            ? `plain:${segment.start}`
            : `match:${segment.start}`;
        if (segment.kind === "plain") {
          return <Fragment key={key}>{segment.text}</Fragment>;
        }
        const isActive = segment.kind === "active-match";
        return (
          <mark
            className={
              isActive
                ? "document-find-match document-find-match--active"
                : "document-find-match"
            }
            data-find-active={isActive ? "true" : undefined}
            data-find-match-index={segment.matchIndex}
            key={key}
          >
            {segment.text}
          </mark>
        );
      })}
      {needsTrailingSentinel ? "\u200b" : null}
    </>
  );
}

/**
 * Scroll `scrollContainer` so the active `<mark data-find-active="true">`
 * inside `matchHost` is centered vertically. Falls back to `scrollIntoView`
 * when an ancestor container owns the scrolling instead.
 */
export function scrollContainerToActiveFindMatch(
  scrollContainer: HTMLElement,
  matchHost: HTMLElement,
  mirrorContainer?: HTMLElement | null,
): boolean {
  const activeMark = matchHost.querySelector<HTMLElement>(
    '[data-find-active="true"]',
  );
  if (!activeMark) {
    return false;
  }

  const targetTop = Math.max(
    0,
    activeMark.offsetTop -
      Math.max(0, (scrollContainer.clientHeight - activeMark.offsetHeight) / 2),
  );

  if (scrollContainer.scrollHeight > scrollContainer.clientHeight) {
    scrollContainer.scrollTop = targetTop;
    if (mirrorContainer) {
      mirrorContainer.scrollTop = scrollContainer.scrollTop;
    }
    return true;
  }

  if (mirrorContainer) {
    scrollContainer.scrollTop = targetTop;
    mirrorContainer.scrollTop = scrollContainer.scrollTop;
    return true;
  }

  if (typeof activeMark.scrollIntoView === "function") {
    activeMark.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return true;
}
