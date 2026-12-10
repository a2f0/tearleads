import {
  Fragment,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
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
 * Read the current DOM text selection only when both endpoints lie inside
 * `element` (for read-only `<article>` / `<pre>` find prefill).
 */
export function readElementSelectionText(
  element: HTMLElement | null,
): string | null {
  const selection = window.getSelection();
  if (!element || !selection || selection.isCollapsed) {
    return null;
  }
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode) {
    return null;
  }
  return element.contains(anchorNode) && element.contains(focusNode)
    ? selection.toString()
    : null;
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

  if (typeof activeMark.scrollIntoView === "function") {
    activeMark.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  if (mirrorContainer) {
    mirrorContainer.scrollTop = scrollContainer.scrollTop;
  }
  return true;
}

/**
 * Keep a scrolling host (and optional textarea mirror) synced to the active
 * match once per `scrollRevision` increment.
 */
export function useScrollToActiveFindMatch(params: {
  readonly isOpen: boolean;
  readonly matchHostRef: RefObject<HTMLElement | null>;
  readonly mirrorContainerRef?: RefObject<HTMLElement | null> | undefined;
  readonly scrollContainerRef: RefObject<HTMLElement | null>;
  readonly scrollRevision: number;
  readonly showHighlights: boolean;
  readonly syncKey?: string | undefined;
}): void {
  const {
    isOpen,
    matchHostRef,
    mirrorContainerRef,
    scrollContainerRef,
    scrollRevision,
    showHighlights,
    syncKey,
  } = params;
  const lastScrolledRevisionRef = useRef(0);

  useLayoutEffect(() => {
    void syncKey;
    const scrollContainer = scrollContainerRef.current;
    const matchHost = matchHostRef.current;
    const mirror = mirrorContainerRef?.current ?? null;
    if (!showHighlights || !scrollContainer || !matchHost) {
      if (!isOpen) {
        lastScrolledRevisionRef.current = 0;
      }
      return;
    }

    if (mirror) {
      mirror.scrollTop = scrollContainer.scrollTop;
      mirror.scrollLeft = scrollContainer.scrollLeft;
    }
    if (
      scrollRevision > 0 &&
      scrollRevision !== lastScrolledRevisionRef.current
    ) {
      scrollContainerToActiveFindMatch(scrollContainer, matchHost, mirror);
      lastScrolledRevisionRef.current = scrollRevision;
    }
  }, [
    isOpen,
    matchHostRef,
    mirrorContainerRef,
    scrollContainerRef,
    scrollRevision,
    showHighlights,
    syncKey,
  ]);
}
