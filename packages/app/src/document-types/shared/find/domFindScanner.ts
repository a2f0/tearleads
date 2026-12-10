import { findTextMatches } from "./textMatchRanges";

const DEFAULT_MAX_DOM_FIND_MATCHES = 2000;
const SKIPPED_TAG_NAMES = new Set([
  "BUTTON",
  "INPUT",
  "NOSCRIPT",
  "OPTION",
  "SCRIPT",
  "SELECT",
  "STYLE",
  "SVG",
  "TEMPLATE",
  "TEXTAREA",
]);
const DOM_FIND_MATCH_ATTR = "data-dom-find-match";
const DOM_FIND_ACTIVE_ATTR = "data-dom-find-active";
const CSS_HIGHLIGHT_ALL = "document-find";
const CSS_HIGHLIGHT_ACTIVE = "document-find-active";

export interface DomFindMatch {
  readonly element: HTMLElement;
  readonly endOffset: number;
  readonly node: Text;
  readonly startOffset: number;
}

export interface DomFindScanResult {
  readonly matches: ReadonlyArray<DomFindMatch>;
  readonly truncated: boolean;
}

interface HighlightOwnerEntry {
  readonly activeRange: Range | null;
  readonly matchRanges: ReadonlyArray<Range>;
}

const highlightOwners = new Map<symbol, HighlightOwnerEntry>();

function isContentEditableAttribute(element: Element): boolean {
  const value = element.getAttribute("contenteditable");
  return value !== null && value.toLowerCase() !== "false";
}

function isElementSkipped(element: Element): boolean {
  if (SKIPPED_TAG_NAMES.has(element.tagName.toUpperCase())) {
    return true;
  }
  if (
    element.hasAttribute("hidden") ||
    element.getAttribute("aria-hidden") === "true" ||
    element.getAttribute("data-find-ignore") === "true" ||
    isContentEditableAttribute(element) ||
    element.getAttribute("role") === "dialog" ||
    element.classList.contains("document-find-bar") ||
    element.classList.contains("mini-app-modal-backdrop")
  ) {
    return true;
  }
  const style = window.getComputedStyle(element);
  return (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.clipPath === "inset(50%)"
  );
}

function createVisibleTextWalker(root: HTMLElement): TreeWalker {
  return document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node: Node): number {
        if (node instanceof Element) {
          return isElementSkipped(node)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        }
        return node instanceof Text && node.data.length > 0
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    },
  );
}

function collectMatchesFromTextNode(params: {
  readonly matchCase: boolean | undefined;
  readonly matches: DomFindMatch[];
  readonly maxMatches: number;
  readonly node: Text;
  readonly parentElement: HTMLElement;
  readonly query: string;
}): boolean {
  const { matchCase, matches, maxMatches, node, parentElement, query } = params;
  const remaining = maxMatches - matches.length;
  if (remaining <= 0) {
    const probe = findTextMatches(node.data, query, {
      matchCase,
      maxMatches: 1,
    });
    return probe.matches.length > 0;
  }
  const found = findTextMatches(node.data, query, {
    matchCase,
    maxMatches: remaining,
  });
  for (const range of found.matches) {
    matches.push({
      element: parentElement,
      endOffset: range.end,
      node,
      startOffset: range.start,
    });
  }
  return found.truncated;
}

/**
 * Scan visible read-only DOM text nodes under `root` without mutating any DOM
 * nodes. Skips form controls, buttons, hidden elements, and masked secrets
 * tagged with `data-find-ignore="true"`.
 */
export function scanDomTextMatches(
  root: HTMLElement,
  query: string,
  options: {
    readonly matchCase?: boolean | undefined;
    readonly maxMatches?: number | undefined;
  } = {},
): DomFindScanResult {
  if (query.length === 0) {
    return { matches: [], truncated: false };
  }
  const maxMatches = Math.max(
    1,
    options.maxMatches ?? DEFAULT_MAX_DOM_FIND_MATCHES,
  );
  const matches: DomFindMatch[] = [];
  let truncated = false;

  const walker = createVisibleTextWalker(root);
  let currentNode = walker.nextNode();
  while (currentNode) {
    if (
      currentNode instanceof Text &&
      currentNode.parentElement instanceof HTMLElement
    ) {
      truncated = collectMatchesFromTextNode({
        matchCase: options.matchCase,
        matches,
        maxMatches,
        node: currentNode,
        parentElement: currentNode.parentElement,
        query,
      });
      if (truncated) {
        break;
      }
    }
    currentNode = walker.nextNode();
  }

  return { matches, truncated };
}

/**
 * Keep the active match anchored to the same DOM text node and offset when a
 * live DOM update inserts or removes matches around it.
 */
export function pickPreservedDomMatchIndex(
  previousMatches: ReadonlyArray<DomFindMatch>,
  previousActiveIndex: number,
  nextMatches: ReadonlyArray<DomFindMatch>,
): number {
  if (nextMatches.length === 0) {
    return -1;
  }
  const previousActive = previousMatches[previousActiveIndex];
  if (!previousActive) {
    return Math.min(Math.max(previousActiveIndex, 0), nextMatches.length - 1);
  }
  const exactIndex = nextMatches.findIndex(
    (match) =>
      match.node === previousActive.node &&
      match.startOffset === previousActive.startOffset,
  );
  if (exactIndex >= 0) {
    return exactIndex;
  }
  const sameNodeIndex = nextMatches.findIndex(
    (match) => match.node === previousActive.node,
  );
  if (sameNodeIndex >= 0) {
    return sameNodeIndex;
  }
  const sameElementIndex = nextMatches.findIndex(
    (match) => match.element === previousActive.element,
  );
  if (sameElementIndex >= 0) {
    return sameElementIndex;
  }
  return Math.min(Math.max(previousActiveIndex, 0), nextMatches.length - 1);
}

interface HighlightRegistryLike {
  readonly delete: (name: string) => void;
  readonly set: (name: string, highlight: unknown) => void;
}

function getCssHighlightRegistry(): HighlightRegistryLike | null {
  const cssGlobal = Reflect.get(globalThis, "CSS");
  if (typeof cssGlobal !== "object" || cssGlobal === null) {
    return null;
  }
  const highlights = Reflect.get(cssGlobal, "highlights");
  if (typeof highlights !== "object" || highlights === null) {
    return null;
  }
  const setFn = Reflect.get(highlights, "set");
  const deleteFn = Reflect.get(highlights, "delete");
  if (typeof setFn !== "function" || typeof deleteFn !== "function") {
    return null;
  }
  return {
    delete: (name) => {
      Reflect.apply(deleteFn, highlights, [name]);
    },
    set: (name, value) => {
      Reflect.apply(setFn, highlights, [name, value]);
    },
  };
}

function createHighlightObject(ranges: ReadonlyArray<Range>): unknown | null {
  const highlightCtor = Reflect.get(globalThis, "Highlight");
  if (typeof highlightCtor !== "function") {
    return null;
  }
  return Reflect.construct(highlightCtor, [...ranges]);
}

function syncCssHighlights(): void {
  const registry = getCssHighlightRegistry();
  if (!registry) {
    return;
  }
  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];
  for (const entry of highlightOwners.values()) {
    for (const range of entry.matchRanges) {
      allRanges.push(range);
    }
    if (entry.activeRange) {
      activeRanges.push(entry.activeRange);
    }
  }
  if (allRanges.length === 0) {
    registry.delete(CSS_HIGHLIGHT_ALL);
  } else {
    const highlight = createHighlightObject(allRanges);
    if (highlight) {
      registry.set(CSS_HIGHLIGHT_ALL, highlight);
    }
  }
  if (activeRanges.length === 0) {
    registry.delete(CSS_HIGHLIGHT_ACTIVE);
  } else {
    const highlight = createHighlightObject(activeRanges);
    if (highlight) {
      registry.set(CSS_HIGHLIGHT_ACTIVE, highlight);
    }
  }
}

function createMatchRange(match: DomFindMatch): Range | null {
  if (!match.node.isConnected || match.endOffset > match.node.data.length) {
    return null;
  }
  const range = document.createRange();
  range.setStart(match.node, match.startOffset);
  range.setEnd(match.node, match.endOffset);
  return range;
}

function clearStampedElements(stampedElements: Set<HTMLElement>): void {
  for (const element of stampedElements) {
    element.removeAttribute(DOM_FIND_MATCH_ATTR);
    element.removeAttribute(DOM_FIND_ACTIVE_ATTR);
  }
  stampedElements.clear();
}

export function clearDomFindHighlights(
  ownerId: symbol,
  stampedElements: Set<HTMLElement>,
): void {
  clearStampedElements(stampedElements);
  if (highlightOwners.delete(ownerId)) {
    syncCssHighlights();
  }
}

function stampMatchElement(
  match: DomFindMatch,
  isActive: boolean,
  stampedElements: Set<HTMLElement>,
): void {
  match.element.setAttribute(DOM_FIND_MATCH_ATTR, "true");
  if (isActive) {
    match.element.setAttribute(DOM_FIND_ACTIVE_ATTR, "true");
  }
  stampedElements.add(match.element);
}

/**
 * Paint DOM find matches without mutating React-managed DOM nodes: registers
 * exact `Range` highlights via `CSS.highlights` when supported, and always
 * stamps element-level `data-dom-find-*` attributes as both the fallback
 * highlight hook and the scroll-margin / test target.
 */
export function applyDomFindHighlights(params: {
  readonly activeIndex: number;
  readonly matches: ReadonlyArray<DomFindMatch>;
  readonly ownerId: symbol;
  readonly stampedElements: Set<HTMLElement>;
}): void {
  const { activeIndex, matches, ownerId, stampedElements } = params;
  clearStampedElements(stampedElements);

  if (matches.length === 0) {
    if (highlightOwners.delete(ownerId)) {
      syncCssHighlights();
    }
    return;
  }

  const matchRanges: Range[] = [];
  let activeRange: Range | null = null;
  const hasCssHighlights = getCssHighlightRegistry() !== null;

  for (const [index, match] of matches.entries()) {
    const isActive = index === activeIndex;
    stampMatchElement(match, isActive, stampedElements);
    if (!hasCssHighlights) {
      continue;
    }
    const range = createMatchRange(match);
    if (!range) {
      continue;
    }
    if (isActive) {
      activeRange = range;
    } else {
      matchRanges.push(range);
    }
  }

  if (hasCssHighlights) {
    highlightOwners.set(ownerId, { activeRange, matchRanges });
    syncCssHighlights();
  }
}

export function scrollDomFindMatchIntoView(
  match: DomFindMatch | undefined,
): void {
  if (!match?.element.isConnected) {
    return;
  }
  if (typeof match.element.scrollIntoView === "function") {
    match.element.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}
