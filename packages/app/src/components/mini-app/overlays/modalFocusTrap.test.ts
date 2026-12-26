import { afterEach, expect, test } from "bun:test";
import { getTabbableElements, trapTabInDialog } from "./modalFocusTrap";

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
