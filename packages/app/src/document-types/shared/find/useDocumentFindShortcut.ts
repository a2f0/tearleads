import { KEYBOARD_PANE_HOST_ATTR } from "@tearleads/windowing";
import { type RefObject, useEffect, useRef } from "react";
import type { DocumentFindCloseReason } from "./DocumentFindBar";
import { extractInlineSelectionQuery } from "./textMatchRanges";

const PANE_HOST_SELECTOR = `[${KEYBOARD_PANE_HOST_ATTR}="true"]`;
const FIND_CONTAINER_ATTR = "data-document-find-container";
const FIND_CONTAINER_SELECTOR = `[${FIND_CONTAINER_ATTR}="true"]`;
const FIND_BAR_SELECTOR = ".document-find-bar";
const MODAL_OVERLAY_SELECTOR =
  '[role="dialog"][aria-modal="true"], .mini-app-modal-backdrop';

function isVisibleElement(element: HTMLElement): boolean {
  if (element.hidden || element.closest("[hidden]") !== null) {
    return false;
  }
  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

function readZIndex(element: HTMLElement): number {
  const inline = Number.parseInt(element.style.zIndex, 10);
  if (!Number.isNaN(inline)) {
    return inline;
  }
  const computed = Number.parseInt(window.getComputedStyle(element).zIndex, 10);
  return Number.isNaN(computed) ? 0 : computed;
}

function findTopmostElementByZIndex(
  elements: ReadonlyArray<HTMLElement>,
): HTMLElement | null {
  let winner: HTMLElement | null = null;
  let winnerZ = Number.NEGATIVE_INFINITY;
  for (const element of elements) {
    const z = readZIndex(element);
    if (z >= winnerZ) {
      winner = element;
      winnerZ = z;
    }
  }
  return winner;
}

function findTopmostVisiblePaneHost(): HTMLElement | null {
  const hosts = Array.from(
    document.querySelectorAll<HTMLElement>(PANE_HOST_SELECTOR),
  ).filter(isVisibleElement);
  return findTopmostElementByZIndex(hosts);
}

// Only modals scoped to this container's pane host or global root modals (not
// inside any pane host) cover this container; a dialog open in another window
// must not block Find in this window.
function findCoveringModal(
  containerHost: HTMLElement | null,
): HTMLElement | null {
  const modals = Array.from(
    document.querySelectorAll<HTMLElement>(MODAL_OVERLAY_SELECTOR),
  ).filter((modal) => {
    if (!isVisibleElement(modal)) {
      return false;
    }
    const modalHost = modal.closest<HTMLElement>(PANE_HOST_SELECTOR);
    return modalHost === null || modalHost === containerHost;
  });
  return findTopmostElementByZIndex(modals);
}

/**
 * Determine whether a document container owns a document-level Find shortcut.
 */
function isContainerEligibleForFindShortcut(
  container: HTMLElement,
  target: EventTarget | null,
): boolean {
  if (!container.isConnected || !isVisibleElement(container)) {
    return false;
  }

  const containerHost = container.closest<HTMLElement>(PANE_HOST_SELECTOR);
  const coveringModal = findCoveringModal(containerHost);
  if (coveringModal && !coveringModal.contains(container)) {
    return false;
  }

  const targetElement = target instanceof Element ? target : null;
  const targetNode = target instanceof Node ? target : null;

  // If multiple enabled Find containers share a pane host and focus sits inside
  // one of them, only that focused container handles the shortcut.
  const targetFindContainer = targetElement?.closest<HTMLElement>(
    FIND_CONTAINER_SELECTOR,
  );
  if (
    targetFindContainer &&
    targetFindContainer !== container &&
    !container.contains(targetFindContainer)
  ) {
    return false;
  }

  if (containerHost) {
    const targetHost = targetElement?.closest<HTMLElement>(PANE_HOST_SELECTOR);
    if (targetHost) {
      return targetHost === containerHost;
    }
    return findTopmostVisiblePaneHost() === containerHost;
  }

  if (
    targetNode === null ||
    targetNode === document ||
    targetNode === document.body ||
    targetNode === document.documentElement
  ) {
    return document.querySelector(PANE_HOST_SELECTOR) === null;
  }

  return container.contains(targetNode);
}

function matchesLatinOrPhysicalKey(
  event: KeyboardEvent,
  letter: string,
  physicalCode: string,
): boolean {
  if (event.key.toLowerCase() === letter) {
    return true;
  }
  // Use physical key codes only when the layout produces a non-ASCII letter
  // (e.g. Cyrillic) so Latin non-QWERTY layouts (Dvorak/Colemak) keep their
  // own Cmd+U / Cmd+I / Cmd+D bindings intact.
  return !/^[a-z]$/i.test(event.key) && event.code === physicalCode;
}

function isPrimaryFindChord(event: KeyboardEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    matchesLatinOrPhysicalKey(event, "f", "KeyF")
  );
}

function isStepFindChord(event: KeyboardEvent): "next" | "previous" | null {
  if (event.altKey) {
    return null;
  }
  if (
    (event.metaKey || event.ctrlKey) &&
    matchesLatinOrPhysicalKey(event, "g", "KeyG")
  ) {
    return event.shiftKey ? "previous" : "next";
  }
  if (!event.metaKey && !event.ctrlKey && event.key === "F3") {
    return event.shiftKey ? "previous" : "next";
  }
  return null;
}

function isPlainEscape(event: KeyboardEvent): boolean {
  return (
    event.key === "Escape" &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

interface FindShortcutCallbacks {
  readonly getSelectedText?: (() => string | null) | undefined;
  readonly isOpen: boolean;
  readonly onClose: (reason?: DocumentFindCloseReason) => void;
  readonly onNext: () => void;
  readonly onOpen: (initialQuery?: string) => void;
  readonly onPrevious: () => void;
}

function handleOpenFindEscape(
  event: KeyboardEvent,
  container: HTMLElement,
  onClose: FindShortcutCallbacks["onClose"],
): void {
  if (
    !isPlainEscape(event) ||
    !(event.target instanceof Node) ||
    !container.contains(event.target) ||
    !isContainerEligibleForFindShortcut(container, event.target)
  ) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const fromFindBar =
    event.target instanceof Element &&
    event.target.closest(FIND_BAR_SELECTOR) !== null;
  onClose(fromFindBar ? "bar-escape" : "editor-escape");
}

function dispatchFindShortcutEvent(
  event: KeyboardEvent,
  container: HTMLElement,
  callbacks: FindShortcutCallbacks,
): void {
  if (event.defaultPrevented || event.isComposing) {
    return;
  }
  if (isPrimaryFindChord(event)) {
    if (!isContainerEligibleForFindShortcut(container, event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const selectionQuery = extractInlineSelectionQuery(
      callbacks.getSelectedText?.(),
    );
    callbacks.onOpen(selectionQuery ?? undefined);
    return;
  }
  if (!callbacks.isOpen) {
    return;
  }
  const stepDirection = isStepFindChord(event);
  if (stepDirection !== null) {
    if (!isContainerEligibleForFindShortcut(container, event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (stepDirection === "next") {
      callbacks.onNext();
    } else {
      callbacks.onPrevious();
    }
    return;
  }
  handleOpenFindEscape(event, container, callbacks.onClose);
}

export function useDocumentFindShortcut(params: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly enabled?: boolean | undefined;
  readonly getSelectedText?: (() => string | null) | undefined;
  readonly isOpen: boolean;
  readonly onClose: (reason?: DocumentFindCloseReason) => void;
  readonly onNext: () => void;
  readonly onOpen: (initialQuery?: string) => void;
  readonly onPrevious: () => void;
}): void {
  const {
    containerRef,
    enabled = true,
    getSelectedText,
    isOpen,
    onClose,
    onNext,
    onOpen,
    onPrevious,
  } = params;
  const callbacksRef = useRef<FindShortcutCallbacks>({
    getSelectedText,
    isOpen,
    onClose,
    onNext,
    onOpen,
    onPrevious,
  });
  callbacksRef.current = {
    getSelectedText,
    isOpen,
    onClose,
    onNext,
    onOpen,
    onPrevious,
  };

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const container = containerRef.current;
    container?.setAttribute(FIND_CONTAINER_ATTR, "true");
    const handleKeyDown = (event: KeyboardEvent) => {
      const currentContainer = containerRef.current;
      if (currentContainer) {
        dispatchFindShortcutEvent(
          event,
          currentContainer,
          callbacksRef.current,
        );
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      container?.removeAttribute(FIND_CONTAINER_ATTR);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [containerRef, enabled]);
}
