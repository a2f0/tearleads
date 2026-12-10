import { afterEach, expect, test } from "bun:test";
import {
  applyDomFindHighlights,
  clearDomFindHighlights,
  scanDomTextMatches,
} from "./domFindScanner";

const originalCssDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "CSS",
);
const originalHighlightDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "Highlight",
);

function restoreGlobals() {
  if (originalCssDescriptor) {
    Object.defineProperty(globalThis, "CSS", originalCssDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "CSS");
  }
  if (originalHighlightDescriptor) {
    Object.defineProperty(globalThis, "Highlight", originalHighlightDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "Highlight");
  }
}

afterEach(() => {
  document.body.innerHTML = "";
  restoreGlobals();
});

test("scans visible nested DOM text nodes with case sensitivity and truncation without mutating DOM", () => {
  const root = document.createElement("div");
  root.innerHTML = `
    <dl>
      <dt>Alpha Label</dt>
      <dd><span id="val-1">alpha and ALPHA</span></dd>
      <dd><span id="val-2">trailing alpha</span></dd>
    </dl>
  `;
  document.body.append(root);
  const firstTextNode = root.querySelector("#val-1")?.firstChild;
  expect(firstTextNode).toBeInstanceOf(Text);

  const insensitive = scanDomTextMatches(root, "alpha");
  expect(insensitive.truncated).toBe(false);
  expect(insensitive.matches).toHaveLength(4);
  expect(insensitive.matches[0]?.element.tagName).toBe("DT");
  expect(insensitive.matches[1]?.startOffset).toBe(0);
  expect(insensitive.matches[1]?.endOffset).toBe(5);
  expect(insensitive.matches[2]?.startOffset).toBe(10);
  expect(insensitive.matches[2]?.endOffset).toBe(15);

  const sensitive = scanDomTextMatches(root, "ALPHA", { matchCase: true });
  expect(sensitive.matches).toHaveLength(1);
  expect(sensitive.matches[0]?.element.id).toBe("val-1");

  const truncated = scanDomTextMatches(root, "alpha", { maxMatches: 2 });
  expect(truncated.matches).toHaveLength(2);
  expect(truncated.truncated).toBe(true);

  expect(firstTextNode?.isConnected).toBe(true);
  expect(root.querySelector("#val-1")?.firstChild).toBe(firstTextNode);
});

test("skips interactive controls, hidden subtrees, dialogs, find bar, and data-find-ignore secrets", () => {
  const root = document.createElement("div");
  root.innerHTML = `
    <div class="document-find-bar"><span>needle</span></div>
    <button type="button">needle button</button>
    <input value="needle input" />
    <textarea>needle textarea</textarea>
    <select><option>needle option</option></select>
    <svg><text>needle svg</text></svg>
    <div hidden><span>needle hidden</span></div>
    <div aria-hidden="true"><span>needle aria-hidden</span></div>
    <div style="display: none"><span>needle display-none</span></div>
    <div style="visibility: hidden"><span>needle visibility-hidden</span></div>
    <span style="clip-path: inset(50%)">needle sr-only</span>
    <span data-find-ignore="true">needle masked secret</span>
    <div contenteditable="true">needle editable</div>
    <div contenteditable="">needle implicit-editable</div>
    <div role="dialog"><span>needle dialog</span></div>
    <div class="mini-app-modal-backdrop"><span>needle backdrop</span></div>
    <p id="visible">needle visible</p>
  `;
  document.body.append(root);

  const result = scanDomTextMatches(root, "needle");
  expect(result.matches).toHaveLength(1);
  expect(result.matches[0]?.element.id).toBe("visible");
});

test("stamps and cleans element fallback attributes without mutating text nodes", () => {
  const root = document.createElement("div");
  root.innerHTML = `<p id="a">match one</p><p id="b">match two</p>`;
  document.body.append(root);
  const textNode = root.querySelector("#a")?.firstChild;

  const owner = Symbol("owner-fallback");
  const stamped = new Set<HTMLElement>();
  const { matches } = scanDomTextMatches(root, "match");

  applyDomFindHighlights({
    activeIndex: 1,
    matches,
    ownerId: owner,
    stampedElements: stamped,
  });

  const elemA = root.querySelector("#a");
  const elemB = root.querySelector("#b");
  expect(elemA?.getAttribute("data-dom-find-match")).toBe("true");
  expect(elemA?.getAttribute("data-dom-find-active")).toBeNull();
  expect(elemB?.getAttribute("data-dom-find-match")).toBe("true");
  expect(elemB?.getAttribute("data-dom-find-active")).toBe("true");
  expect(textNode?.isConnected).toBe(true);

  clearDomFindHighlights(owner, stamped);
  expect(elemA?.hasAttribute("data-dom-find-match")).toBe(false);
  expect(elemB?.hasAttribute("data-dom-find-match")).toBe(false);
  expect(elemB?.hasAttribute("data-dom-find-active")).toBe(false);
  expect(stamped.size).toBe(0);
});

test("merges CSS.highlights ranges across multiple owners and removes only cleared owners", () => {
  class FakeHighlight {
    readonly ranges: Range[];
    constructor(...ranges: Range[]) {
      this.ranges = ranges;
    }
  }
  const registry = new Map<string, FakeHighlight>();
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { highlights: registry },
    writable: true,
  });
  Object.defineProperty(globalThis, "Highlight", {
    configurable: true,
    value: FakeHighlight,
    writable: true,
  });

  const first = document.createElement("div");
  first.innerHTML = `<span>alpha alpha</span>`;
  const second = document.createElement("div");
  second.innerHTML = `<span>alpha</span>`;
  document.body.append(first, second);

  const ownerA = Symbol("owner-a");
  const ownerB = Symbol("owner-b");
  const stampedA = new Set<HTMLElement>();
  const stampedB = new Set<HTMLElement>();

  applyDomFindHighlights({
    activeIndex: 0,
    matches: scanDomTextMatches(first, "alpha").matches,
    ownerId: ownerA,
    stampedElements: stampedA,
  });
  applyDomFindHighlights({
    activeIndex: 0,
    matches: scanDomTextMatches(second, "alpha").matches,
    ownerId: ownerB,
    stampedElements: stampedB,
  });

  expect(registry.get("document-find")?.ranges).toHaveLength(1);
  expect(registry.get("document-find-active")?.ranges).toHaveLength(2);

  clearDomFindHighlights(ownerA, stampedA);
  expect(registry.has("document-find")).toBe(false);
  expect(registry.get("document-find-active")?.ranges).toHaveLength(1);

  clearDomFindHighlights(ownerB, stampedB);
  expect(registry.has("document-find")).toBe(false);
  expect(registry.has("document-find-active")).toBe(false);
});
