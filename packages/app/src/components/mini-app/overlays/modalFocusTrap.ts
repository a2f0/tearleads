export const MODAL_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';
export const OVERLAY_POPUP_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="menubar"], .menu, .routed-pane-sheet';

const TABBABLE_SELECTOR =
  'a[href], area[href], audio[controls], video[controls], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, summary, [tabindex], [contenteditable]';

const FORM_CONTROL_TAGS = new Set([
  "BUTTON",
  "FIELDSET",
  "INPUT",
  "OBJECT",
  "OUTPUT",
  "SELECT",
  "TEXTAREA",
]);

function getComputedStyleSafe(
  element: HTMLElement,
): CSSStyleDeclaration | null {
  const view = element.ownerDocument.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") {
    return null;
  }
  return view.getComputedStyle(element);
}

function parseTabIndexAttribute(element: HTMLElement): number | null {
  const raw = element.getAttribute("tabindex");
  if (raw === null) {
    return null;
  }
  const match = /^[+-]?\d+/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const parsed = Number.parseInt(match[0], 10);
  return Number.isNaN(parsed) ? null : parsed;
}

function isContentEditable(element: HTMLElement): boolean {
  const value = element.getAttribute("contenteditable");
  if (value === null) {
    return false;
  }
  const normalized = value.toLowerCase();
  return (
    normalized === "" ||
    normalized === "true" ||
    normalized === "plaintext-only"
  );
}

function isFirstSummaryOfDetails(element: HTMLElement): boolean {
  const parent = element.parentElement;
  if (parent?.tagName !== "DETAILS") {
    return false;
  }
  for (const child of parent.children) {
    if (child.tagName === "SUMMARY") {
      return child === element;
    }
  }
  return false;
}

function isNativelyTabbable(element: HTMLElement): boolean {
  if (isContentEditable(element)) {
    return true;
  }
  switch (element.tagName) {
    case "A":
    case "AREA":
      return element.hasAttribute("href");
    case "AUDIO":
    case "VIDEO":
      return element.hasAttribute("controls");
    case "BUTTON":
    case "IFRAME":
    case "SELECT":
    case "TEXTAREA":
      return true;
    case "INPUT":
      return (element as HTMLInputElement).type !== "hidden";
    case "SUMMARY":
      return isFirstSummaryOfDetails(element);
    default:
      return false;
  }
}

function findFirstLegend(fieldset: HTMLElement): Element | null {
  for (const child of fieldset.children) {
    if (child.tagName === "LEGEND") {
      return child;
    }
  }
  return null;
}

function isInsideDisabledFieldset(element: HTMLElement): boolean {
  if (!FORM_CONTROL_TAGS.has(element.tagName)) {
    return false;
  }
  let previous: HTMLElement = element;
  let current: HTMLElement | null = element.parentElement;
  while (current) {
    if (
      current.tagName === "FIELDSET" &&
      current.hasAttribute("disabled") &&
      !findFirstLegend(current)?.contains(previous)
    ) {
      return true;
    }
    previous = current;
    current = current.parentElement;
  }
  return false;
}

function isDisabledControl(element: HTMLElement): boolean {
  if (element.hasAttribute("disabled")) {
    return true;
  }
  if ("disabled" in element && (element as HTMLButtonElement).disabled) {
    return true;
  }
  return isInsideDisabledFieldset(element);
}

function isNodeHiddenOrInert(
  node: HTMLElement,
  style: CSSStyleDeclaration | null,
): boolean {
  if (node.hasAttribute("hidden") || node.hasAttribute("inert")) {
    return true;
  }
  if (
    "inert" in node &&
    (node as HTMLElement & { inert?: boolean }).inert === true
  ) {
    return true;
  }
  if (style?.display === "none") {
    return true;
  }
  const parent = node.parentElement;
  return (
    parent?.tagName === "DETAILS" &&
    !(parent as HTMLDetailsElement).open &&
    !isFirstSummaryOfDetails(node)
  );
}

export function isElementHiddenOrInert(
  element: HTMLElement,
  boundary: HTMLElement | null,
): boolean {
  const ownStyle = getComputedStyleSafe(element);
  if (
    ownStyle?.visibility === "hidden" ||
    ownStyle?.visibility === "collapse"
  ) {
    return true;
  }

  let current: HTMLElement | null = element;
  while (current) {
    const style =
      current === element ? ownStyle : getComputedStyleSafe(current);
    if (isNodeHiddenOrInert(current, style)) {
      return true;
    }
    if (current === boundary) {
      break;
    }
    current = current.parentElement;
  }
  return false;
}

function hasActiveBusyOverlay(dialog: HTMLElement): boolean {
  const overlays = dialog.querySelectorAll<HTMLElement>(".mini-app-modal-busy");
  for (const overlay of overlays) {
    if (
      overlay.closest(MODAL_DIALOG_SELECTOR) === dialog &&
      !isElementHiddenOrInert(overlay, dialog)
    ) {
      return true;
    }
  }
  return false;
}

function isNamedRadio(element: HTMLElement): element is HTMLInputElement {
  return (
    element instanceof HTMLInputElement &&
    element.type === "radio" &&
    element.name !== ""
  );
}

function filterRadioGroups(
  candidates: HTMLElement[],
  dialog: HTMLElement,
): HTMLElement[] {
  const groups = new Map<string, HTMLInputElement[]>();
  const scopeIds = new WeakMap<Node, number>();
  let nextScopeId = 0;

  for (const element of candidates) {
    if (!isNamedRadio(element)) {
      continue;
    }
    const scope: Node = element.form ?? dialog;
    let scopeId = scopeIds.get(scope);
    if (scopeId === undefined) {
      nextScopeId += 1;
      scopeId = nextScopeId;
      scopeIds.set(scope, scopeId);
    }
    const key = `${scopeId}:${element.name}`;
    const group = groups.get(key);
    if (group) {
      group.push(element);
    } else {
      groups.set(key, [element]);
    }
  }

  if (groups.size === 0) {
    return candidates;
  }

  const active = dialog.ownerDocument.activeElement;
  const activeRadios = new Set<HTMLInputElement>();
  for (const group of groups.values()) {
    const representative =
      group.find((radio) => radio === active) ??
      group.find((radio) => radio.checked) ??
      group[0];
    if (representative) {
      activeRadios.add(representative);
    }
  }

  return candidates.filter(
    (element) => !isNamedRadio(element) || activeRadios.has(element),
  );
}

function isTabbableCandidate(
  element: HTMLElement,
  dialog: HTMLElement,
): boolean {
  if (element.closest(MODAL_DIALOG_SELECTOR) !== dialog) {
    return false;
  }
  const tabIndex = parseTabIndexAttribute(element);
  if (tabIndex !== null && tabIndex < 0) {
    return false;
  }
  if (tabIndex === null && !isNativelyTabbable(element)) {
    return false;
  }
  return (
    !isDisabledControl(element) && !isElementHiddenOrInert(element, dialog)
  );
}

function sortByTabOrder(elements: HTMLElement[]): HTMLElement[] {
  const indexed = elements.map((element, index) => {
    const parsed = parseTabIndexAttribute(element);
    return {
      element,
      index,
      order: parsed !== null && parsed > 0 ? parsed : 0,
    };
  });
  if (!indexed.some((entry) => entry.order > 0)) {
    return elements;
  }
  return indexed
    .sort((left, right) => {
      if (left.order === right.order) {
        return left.index - right.index;
      }
      if (left.order === 0) {
        return 1;
      }
      if (right.order === 0) {
        return -1;
      }
      return left.order - right.order;
    })
    .map((entry) => entry.element);
}

/**
 * Returns every element inside `dialog` that participates in sequential Tab
 * focus order, respecting HTML disabled/fieldset, hidden/inert, computed
 * display/visibility, closed `<details>`, named radio groups, nested dialogs,
 * active `MiniAppModalBusyOverlay` covers, and positive `tabindex` order.
 */
export function getTabbableElements(dialog: HTMLElement): HTMLElement[] {
  if (hasActiveBusyOverlay(dialog)) {
    return [];
  }

  const candidates: HTMLElement[] = [];
  for (const element of dialog.querySelectorAll<HTMLElement>(
    TABBABLE_SELECTOR,
  )) {
    if (isTabbableCandidate(element, dialog)) {
      candidates.push(element);
    }
  }

  return sortByTabOrder(filterRadioGroups(candidates, dialog));
}

export function isPlainTabKey(event: KeyboardEvent): boolean {
  return (
    event.key === "Tab" &&
    !event.defaultPrevented &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  );
}

function focusDialogContainer(dialog: HTMLElement): void {
  if (!dialog.hasAttribute("tabindex")) {
    dialog.tabIndex = -1;
  }
  dialog.focus();
}

function trapFromNonTabbableFocus(
  active: Element,
  tabbables: readonly HTMLElement[],
  first: HTMLElement,
  last: HTMLElement,
  event: KeyboardEvent,
): void {
  // `active` sits inside `dialog` on a non-tabbable element (such as `dialog`
  // itself or an internal `tabIndex={-1}` body container). Wrap only when no
  // tabbable descendant lies in the requested direction inside `dialog`.
  if (event.shiftKey) {
    const hasTabbableBefore = tabbables.some((element) =>
      Boolean(
        element.compareDocumentPosition(active) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    );
    if (!hasTabbableBefore) {
      event.preventDefault();
      last.focus();
    }
    return;
  }

  const hasTabbableAfter = tabbables.some((element) =>
    Boolean(
      active.compareDocumentPosition(element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  );
  if (!hasTabbableAfter) {
    event.preventDefault();
    first.focus();
  }
}

function isNativeMediaWithControls(element: HTMLElement): boolean {
  return (
    (element.tagName === "AUDIO" || element.tagName === "VIDEO") &&
    element.hasAttribute("controls")
  );
}

function recoverFocusAfterNativeMediaTab(
  dialog: HTMLElement,
  target: HTMLElement,
): void {
  const doc = dialog.ownerDocument;
  const view = doc.defaultView;
  let settled = false;
  let timerId: number | undefined;

  const cleanup = () => {
    if (settled) {
      return;
    }
    settled = true;
    doc.removeEventListener("focusin", handleFocusIn, true);
    if (timerId !== undefined && view) {
      view.clearTimeout(timerId);
    }
  };

  const recoverIfEscaped = () => {
    cleanup();
    if (!dialog.isConnected || !target.isConnected) {
      return;
    }
    const current = doc.activeElement;
    if (!(current instanceof Element) || !dialog.contains(current)) {
      target.focus();
    }
  };

  const handleFocusIn = (focusEvent: FocusEvent) => {
    const next = focusEvent.target;
    if (next instanceof Node && dialog.contains(next)) {
      cleanup();
      return;
    }
    recoverIfEscaped();
  };

  doc.addEventListener("focusin", handleFocusIn, true);
  timerId = view?.setTimeout(recoverIfEscaped, 0);
}

function handleBoundaryWrap(
  dialog: HTMLElement,
  active: HTMLElement,
  target: HTMLElement,
  event: KeyboardEvent,
): void {
  // Browsers keep `document.activeElement` on the `<audio>`/`<video>` host
  // while tabbing through built-in media controls, so let Tab advance natively
  // and pull focus back to `target` only once it leaves `dialog`.
  if (isNativeMediaWithControls(active)) {
    recoverFocusAfterNativeMediaTab(dialog, target);
    return;
  }
  event.preventDefault();
  target.focus();
}

/**
 * Keeps sequential `Tab` and `Shift+Tab` navigation strictly inside `dialog`.
 * Middle transitions are left unprevented so the browser advances naturally;
 * boundary, outside-dialog, and zero-tabbable transitions are intercepted so
 * focus never escapes behind the modal.
 */
export function trapTabInDialog(
  dialog: HTMLElement,
  event: KeyboardEvent,
): void {
  const tabbables = getTabbableElements(dialog);
  const active = dialog.ownerDocument.activeElement;

  const first = tabbables[0];
  const last = tabbables[tabbables.length - 1];
  if (!first || !last) {
    event.preventDefault();
    if (active !== dialog) {
      focusDialogContainer(dialog);
    }
    return;
  }

  if (!(active instanceof Element) || !dialog.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }

  const activeIndex =
    active instanceof HTMLElement ? tabbables.indexOf(active) : -1;
  if (!(active instanceof HTMLElement) || activeIndex === -1) {
    trapFromNonTabbableFocus(active, tabbables, first, last, event);
    return;
  }

  if (event.shiftKey && activeIndex === 0) {
    handleBoundaryWrap(dialog, active, last, event);
  } else if (!event.shiftKey && activeIndex === tabbables.length - 1) {
    handleBoundaryWrap(dialog, active, first, event);
  }
}
