import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type Electrobun from "electrobun/bun";
import type { BrowserWindow, Utils } from "electrobun/bun";
import {
  attachExternalLinkHandler,
  extractNewWindowOpenUrl,
  handleNewWindowOpen,
  isSafeExternalUrl,
} from "./externalLinks";

// Compile-time check against the pinned Electrobun 2 devkit: ensures the real
// `Electrobun.events`, `BrowserWindow`, and `Utils.openExternal` satisfy
// `attachExternalLinkHandler`'s contract without loading native FFI in tests.
function bindElectrobunWindow(
  events: typeof Electrobun.events,
  win: BrowserWindow,
  openExternal: typeof Utils.openExternal,
): void {
  attachExternalLinkHandler(events, win, openExternal);
}

test("attachExternalLinkHandler type-checks against Electrobun 2 APIs", () => {
  expect(typeof bindElectrobunWindow).toBe("function");
});

test("extractNewWindowOpenUrl parses plain strings, JSON details, and objects", () => {
  expect(extractNewWindowOpenUrl("https://billing.stripe.com/session")).toBe(
    "https://billing.stripe.com/session",
  );
  expect(
    extractNewWindowOpenUrl(
      JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_1" }),
    ),
  ).toBe("https://checkout.stripe.com/c/pay/cs_1");
  expect(
    extractNewWindowOpenUrl({
      url: "https://apps.apple.com/account/subscriptions",
    }),
  ).toBe("https://apps.apple.com/account/subscriptions");
  expect(extractNewWindowOpenUrl("{invalid")).toBeNull();
  expect(extractNewWindowOpenUrl(null)).toBeNull();
});

test("handleNewWindowOpen opens only safe HTTPS external URLs", () => {
  const openExternal = mock(() => true);
  expect(
    handleNewWindowOpen(
      { data: { detail: { url: "https://checkout.stripe.com/pay/cs_1" } } },
      openExternal,
    ),
  ).toBe(true);
  expect(openExternal).toHaveBeenCalledWith(
    "https://checkout.stripe.com/pay/cs_1",
  );

  for (const unsafe of [
    "javascript:alert(1)",
    "http://checkout.stripe.com/pay",
    "https://user:pass@checkout.stripe.com/pay",
    "file:///etc/passwd",
  ]) {
    expect(isSafeExternalUrl(unsafe)).toBe(false);
    expect(
      handleNewWindowOpen({ data: { detail: unsafe } }, openExternal),
    ).toBe(false);
  }
  expect(openExternal).toHaveBeenCalledTimes(1);
});

test("attachExternalLinkHandler subscribes to webview event and detaches on close", () => {
  const events = new EventEmitter();
  const windowEmitter = new EventEmitter();
  const opened: string[] = [];
  attachExternalLinkHandler(
    events,
    {
      webview: { id: 42 },
      on: (eventName, listener) => windowEmitter.on(eventName, listener),
    },
    (url) => {
      opened.push(url);
      return true;
    },
  );

  events.emit("new-window-open-99", {
    data: { detail: "https://checkout.stripe.com/ignored-other-webview" },
  });
  events.emit("new-window-open-42", {
    data: { detail: "https://checkout.stripe.com/c/pay/cs_42" },
  });
  expect(opened).toEqual(["https://checkout.stripe.com/c/pay/cs_42"]);
  expect(events.listenerCount("new-window-open-42")).toBe(1);

  windowEmitter.emit("close");
  expect(events.listenerCount("new-window-open-42")).toBe(0);

  events.emit("new-window-open-42", {
    data: { detail: "https://checkout.stripe.com/c/pay/after_close" },
  });
  expect(opened).toEqual(["https://checkout.stripe.com/c/pay/cs_42"]);
});
