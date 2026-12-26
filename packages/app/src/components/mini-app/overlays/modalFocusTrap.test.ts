import { afterEach, expect, test } from "bun:test";
import { trapTabInDialog } from "./modalFocusTrap";
import { getTabbableElements } from "./tabbableElements";

const mounted: HTMLElement[] = [];

afterEach(() => {
  for (const element of mounted.splice(0)) {
    element.remove();
  }
});

function createDialog(html: string): HTMLElement {
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.innerHTML = html;
  document.body.append(dialog);
  mounted.push(dialog);
  return dialog;
}

test("getTabbableElements respects radio groups, details/summary, fieldset legends, contenteditable, visibility overrides, and positive tabindex", () => {
  const dialog = createDialog(`
    <a id="link" href="#top">Link</a>
    <a id="no-href">Not tabbable</a>
    <details id="closed-details">
      <summary id="first-summary">Summary</summary>
      <summary id="second-summary">Extra summary</summary>
      <button id="inside-closed">Hidden inside closed details</button>
    </details>
    <fieldset disabled>
      <legend><button id="in-legend">Legend button</button></legend>
      <button id="in-disabled-fs">Disabled in fieldset</button>
    </fieldset>
    <div style="display: none">
      <button id="display-none">Display none</button>
    </div>
    <div style="visibility: hidden">
      <button id="vis-hidden">Hidden</button>
      <button id="vis-override" style="visibility: visible">Visible child</button>
    </div>
    <div id="ce-empty" contenteditable="">Editable empty</div>
    <div id="ce-false" contenteditable="false">Not editable</div>
    <div id="bad-tab" tabindex="abc">Invalid tabindex</div>
    <input id="r1" type="radio" name="choice" />
    <input id="r2" type="radio" name="choice" checked />
    <button id="pos-2" tabindex="2">Second positive</button>
    <button id="pos-1" tabindex="1">First positive</button>
  `);

  expect(getTabbableElements(dialog).map((el) => el.id)).toEqual([
    "pos-1",
    "pos-2",
    "link",
    "first-summary",
    "in-legend",
    "vis-override",
    "ce-empty",
    "r2",
  ]);
});

test("trapTabInDialog wraps from an active unchecked radio when the radio group ends the dialog", () => {
  const dialog = createDialog(`
    <button id="first">First</button>
    <input id="r1" type="radio" name="mode" />
    <input id="r2" type="radio" name="mode" />
  `);
  const first = dialog.querySelector<HTMLElement>("#first");
  const r1 = dialog.querySelector<HTMLElement>("#r1");
  if (!first || !r1) {
    throw new Error("expected controls");
  }

  r1.focus();
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, event);
  expect(event.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(first);
});

test("trapTabInDialog lets Tab advance inside native media controls and recovers if focus exits dialog", async () => {
  const outside = document.createElement("button");
  outside.textContent = "Outside";
  document.body.append(outside);
  mounted.push(outside);

  // Happy DOM's default UA stylesheet applies `display: none` to `<audio>`
  // even with `controls`; real browsers render `audio[controls]` visible.
  const dialog = createDialog(`
    <button id="close">Close</button>
    <audio id="player" controls style="display: block"></audio>
  `);
  const close = dialog.querySelector<HTMLElement>("#close");
  const player = dialog.querySelector<HTMLElement>("#player");
  if (!close || !player) {
    throw new Error("expected media controls");
  }

  // Forward Tab on last media control is not prevented so native shadow controls remain reachable.
  player.focus();
  const internalTab = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, internalTab);
  expect(internalTab.defaultPrevented).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement).toBe(player);

  // When native Tab past the last internal media control exits the dialog, focus wraps to Close.
  const exitTab = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, exitTab);
  expect(exitTab.defaultPrevented).toBe(false);
  outside.focus();
  expect(document.activeElement).toBe(close);
});

test("trapTabInDialog makes an empty dialog container focusable with tabIndex=-1", () => {
  const dialog = createDialog("<p>Working...</p>");
  expect(dialog.hasAttribute("tabindex")).toBe(false);

  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, event);
  expect(event.defaultPrevented).toBe(true);
  expect(dialog.getAttribute("tabindex")).toBe("-1");
  expect(document.activeElement).toBe(dialog);
});

test("trapTabInDialog lets Tab reach an overflowing scroller after the last button and recovers if focus skips it", () => {
  const outside = document.createElement("button");
  outside.textContent = "Outside";
  document.body.append(outside);
  mounted.push(outside);

  const dialog = createDialog(`
    <button id="download">Download</button>
    <button id="close">Close</button>
    <div id="scroller" style="overflow: auto"><pre>Long preview text</pre></div>
  `);
  const download = dialog.querySelector<HTMLElement>("#download");
  const close = dialog.querySelector<HTMLElement>("#close");
  const scroller = dialog.querySelector<HTMLElement>("#scroller");
  if (!download || !close || !scroller) {
    throw new Error("expected preview elements");
  }
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    value: 600,
  });
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    value: 200,
  });

  // Tab from the last toolbar button is left native so Chromium/Firefox can focus the scroller.
  close.focus();
  const toScroller = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, toScroller);
  expect(toScroller.defaultPrevented).toBe(false);

  // If the browser focuses the scroller, a subsequent Tab wraps cleanly to the first button.
  scroller.focus();
  const fromScroller = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, fromScroller);
  expect(fromScroller.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(download);

  // If a browser skips plain scrollers (Safari) and Tab exits the dialog, recovery wraps to first.
  close.focus();
  const skippedScroller = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, skippedScroller);
  expect(skippedScroller.defaultPrevented).toBe(false);
  outside.focus();
  expect(document.activeElement).toBe(download);
});

test("trapTabInDialog recovers when an unprevented middle Tab skips controls and exits the dialog", () => {
  const outside = document.createElement("button");
  outside.textContent = "Outside";
  document.body.append(outside);
  mounted.push(outside);

  const dialog = createDialog(`
    <input id="phrase" type="text" />
    <button id="cancel">Cancel</button>
    <button id="confirm">Confirm</button>
  `);
  const phrase = dialog.querySelector<HTMLElement>("#phrase");
  if (!phrase) {
    throw new Error("expected input");
  }

  phrase.focus();
  const middleTab = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
  });
  trapTabInDialog(dialog, middleTab);
  expect(middleTab.defaultPrevented).toBe(false);

  // Simulates Safari/WKWebView skipping buttons and dropping focus outside the modal.
  outside.focus();
  expect(document.activeElement).toBe(phrase);
});
