import { afterEach, expect, test } from "bun:test";
import { act, type RenderResult, render } from "@testing-library/react";
import {
  createKeyboardVisibilityStub,
  installTestVisualViewport,
} from "./routedPane.testUtils";
import {
  type SubscribeKeyboardVisibility,
  useMobileKeyboardVisible,
} from "./useMobileKeyboardVisible";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function KeyboardState({
  enabled = true,
  subscribeKeyboardVisibility,
}: {
  enabled?: boolean | undefined;
  subscribeKeyboardVisibility?: SubscribeKeyboardVisibility | undefined;
}) {
  return (
    <output>
      {String(useMobileKeyboardVisible(enabled, subscribeKeyboardVisibility))}
    </output>
  );
}

function mountKeyboardFixture(options: { enabled?: boolean } = {}) {
  const viewport = installTestVisualViewport();
  cleanups.push(viewport.restore);
  const view = render(<KeyboardState enabled={options.enabled} />);
  cleanups.push(() => view.unmount());
  return { view, viewport };
}

function appendControl<T extends HTMLElement>(element: T): T {
  document.body.append(element);
  cleanups.push(() => element.remove());
  return element;
}

function mountNativeSubscription(): {
  stub: ReturnType<typeof createKeyboardVisibilityStub>;
  view: RenderResult;
} {
  const stub = createKeyboardVisibilityStub();
  const view = render(
    <KeyboardState subscribeKeyboardVisibility={stub.subscribe} />,
  );
  cleanups.push(() => view.unmount());
  return { stub, view };
}

test("tracks a software keyboard only for editable controls", () => {
  const { view, viewport } = mountKeyboardFixture();
  const textarea = appendControl(document.createElement("textarea"));
  act(() => textarea.focus());
  expect(view.getByText("false")).toBeTruthy();

  viewport.setKeyboardVisible(true);
  expect(view.getByText("true")).toBeTruthy();

  viewport.setKeyboardVisible(false);
  expect(view.getByText("false")).toBeTruthy();

  const editable = appendControl(document.createElement("div"));
  editable.contentEditable = "true";
  const editableChild = document.createElement("span");
  editableChild.tabIndex = 0;
  editable.append(editableChild);
  act(() => editableChild.focus());
  viewport.setKeyboardVisible(true);
  expect(view.getByText("true")).toBeTruthy();
});

test("ignores controls that do not summon a software keyboard", () => {
  const { view, viewport } = mountKeyboardFixture();
  const readonlyInput = appendControl(document.createElement("input"));
  readonlyInput.readOnly = true;
  act(() => readonlyInput.focus());
  viewport.setKeyboardVisible(true);
  expect(view.getByText("false")).toBeTruthy();
});

test("recovers when a focused input is removed without a focusout event", () => {
  const { view, viewport } = mountKeyboardFixture();
  const input = appendControl(document.createElement("input"));
  act(() => input.focus());
  viewport.setKeyboardVisible(true);
  expect(view.getByText("true")).toBeTruthy();

  input.remove();
  viewport.setKeyboardVisible(false);
  expect(view.getByText("false")).toBeTruthy();
});

test("stays disabled when the keyboard viewport is reduced", () => {
  const { view, viewport } = mountKeyboardFixture({ enabled: false });
  const input = appendControl(document.createElement("input"));
  act(() => input.focus());
  viewport.setKeyboardVisible(true);
  expect(view.getByText("false")).toBeTruthy();
});

test("uses an injected native keyboard signal when the WebView resizes", () => {
  const { stub, view } = mountNativeSubscription();

  act(() => stub.notify(true));
  expect(view.getByText("true")).toBeTruthy();
  act(() => stub.notify(false));
  expect(view.getByText("false")).toBeTruthy();
  view.unmount();
  expect(stub.isSubscribed()).toBe(false);
});

test("clears native keyboard visibility while mobile mode is disabled", () => {
  const { stub, view } = mountNativeSubscription();

  act(() => stub.notify(true));
  expect(view.getByText("true")).toBeTruthy();

  view.rerender(
    <KeyboardState
      enabled={false}
      subscribeKeyboardVisibility={stub.subscribe}
    />,
  );
  expect(view.getByText("false")).toBeTruthy();
  expect(stub.isSubscribed()).toBe(false);

  view.rerender(<KeyboardState subscribeKeyboardVisibility={stub.subscribe} />);
  expect(view.getByText("false")).toBeTruthy();
  expect(stub.isSubscribed()).toBe(true);
});

test("keeps tracking the keyboard when iOS Safari shrinks innerHeight on scroll", () => {
  const definePropertyWithRestore = (
    target: object,
    key: string,
    value: number,
  ) => {
    const original = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    cleanups.push(() => {
      if (original) {
        Object.defineProperty(target, key, original);
      } else {
        Reflect.deleteProperty(target, key);
      }
    });
  };

  const { view, viewport } = mountKeyboardFixture();
  definePropertyWithRestore(document.documentElement, "clientHeight", 549);
  // iOS Safari shrinks `window.innerHeight` by `scrollY` (here 200px) while
  // `documentElement.clientHeight` keeps the full layout viewport height.
  definePropertyWithRestore(window, "innerHeight", 349);

  const input = appendControl(document.createElement("input"));
  act(() => input.focus());
  expect(view.getByText("false")).toBeTruthy();

  act(() => {
    viewport.viewport.height = 314;
    viewport.viewport.dispatchEvent(new Event("resize"));
  });
  expect(view.getByText("true")).toBeTruthy();

  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: 549,
  });
  act(() => {
    viewport.viewport.height = 549;
    viewport.viewport.dispatchEvent(new Event("resize"));
  });
  expect(view.getByText("false")).toBeTruthy();
});
