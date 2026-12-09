import { expect, test } from "bun:test";
import { act, render } from "@testing-library/react";
import {
  type SubscribeKeyboardVisibility,
  useMobileKeyboardVisible,
} from "./useMobileKeyboardVisible";

class TestVisualViewport extends EventTarget {
  height = window.innerHeight;
  scale = 1;
}

function installVisualViewport(): {
  openKeyboard: () => void;
  closeKeyboard: () => void;
  restore: () => void;
} {
  const original = window.visualViewport;
  const viewport = new TestVisualViewport();
  Reflect.set(window, "visualViewport", viewport);

  const resize = (height: number) => {
    viewport.height = height;
    viewport.dispatchEvent(new Event("resize"));
  };
  return {
    openKeyboard: () => resize(window.innerHeight - 200),
    closeKeyboard: () => resize(window.innerHeight),
    restore: () => Reflect.set(window, "visualViewport", original),
  };
}

function KeyboardState({
  enabled = true,
  subscribeKeyboardVisibility,
}: {
  enabled?: boolean;
  subscribeKeyboardVisibility?: SubscribeKeyboardVisibility;
}) {
  return (
    <output>
      {String(useMobileKeyboardVisible(enabled, subscribeKeyboardVisibility))}
    </output>
  );
}

test("tracks a software keyboard only for editable controls", () => {
  const viewport = installVisualViewport();
  const view = render(<KeyboardState />);
  const textarea = document.createElement("textarea");
  const editable = document.createElement("div");

  try {
    document.body.append(textarea);
    act(() => textarea.focus());
    expect(view.getByText("false")).toBeTruthy();

    act(viewport.openKeyboard);
    expect(view.getByText("true")).toBeTruthy();

    act(viewport.closeKeyboard);
    expect(view.getByText("false")).toBeTruthy();

    editable.contentEditable = "true";
    const editableChild = document.createElement("span");
    editableChild.tabIndex = 0;
    editable.append(editableChild);
    document.body.append(editable);
    act(() => editableChild.focus());
    act(viewport.openKeyboard);
    expect(view.getByText("true")).toBeTruthy();
  } finally {
    textarea.remove();
    editable.remove();
    view.unmount();
    viewport.restore();
  }
});

test("ignores controls that do not summon a software keyboard", () => {
  const viewport = installVisualViewport();
  const view = render(<KeyboardState />);
  const readonlyInput = document.createElement("input");

  try {
    readonlyInput.readOnly = true;
    document.body.append(readonlyInput);
    act(() => readonlyInput.focus());
    act(viewport.openKeyboard);
    expect(view.getByText("false")).toBeTruthy();
  } finally {
    readonlyInput.remove();
    view.unmount();
    viewport.restore();
  }
});

test("recovers when a focused input is removed without a focusout event", () => {
  const viewport = installVisualViewport();
  const view = render(<KeyboardState />);
  const input = document.createElement("input");

  try {
    document.body.append(input);
    act(() => input.focus());
    act(viewport.openKeyboard);
    expect(view.getByText("true")).toBeTruthy();

    input.remove();
    act(viewport.closeKeyboard);
    expect(view.getByText("false")).toBeTruthy();
  } finally {
    input.remove();
    view.unmount();
    viewport.restore();
  }
});

test("stays disabled when the keyboard viewport is reduced", () => {
  const viewport = installVisualViewport();
  const view = render(<KeyboardState enabled={false} />);
  const input = document.createElement("input");

  try {
    document.body.append(input);
    act(() => input.focus());
    act(viewport.openKeyboard);
    expect(view.getByText("false")).toBeTruthy();
  } finally {
    input.remove();
    view.unmount();
    viewport.restore();
  }
});

test("uses an injected native keyboard signal when the WebView resizes", () => {
  let notify: ((visible: boolean) => void) | undefined;
  const subscribe: SubscribeKeyboardVisibility = (listener) => {
    notify = listener;
    return () => {
      notify = undefined;
    };
  };
  const view = render(
    <KeyboardState subscribeKeyboardVisibility={subscribe} />,
  );

  act(() => notify?.(true));
  expect(view.getByText("true")).toBeTruthy();
  act(() => notify?.(false));
  expect(view.getByText("false")).toBeTruthy();
  view.unmount();
  expect(notify).toBeUndefined();
});

test("clears native keyboard visibility while mobile mode is disabled", () => {
  let notify: ((visible: boolean) => void) | undefined;
  const subscribe: SubscribeKeyboardVisibility = (listener) => {
    notify = listener;
    return () => {
      notify = undefined;
    };
  };
  const view = render(
    <KeyboardState subscribeKeyboardVisibility={subscribe} />,
  );

  act(() => notify?.(true));
  expect(view.getByText("true")).toBeTruthy();

  view.rerender(
    <KeyboardState enabled={false} subscribeKeyboardVisibility={subscribe} />,
  );
  expect(view.getByText("false")).toBeTruthy();
  expect(notify).toBeUndefined();

  view.rerender(<KeyboardState subscribeKeyboardVisibility={subscribe} />);
  expect(view.getByText("false")).toBeTruthy();
  expect(notify).toBeDefined();

  view.unmount();
});

test("keeps tracking the keyboard when iOS Safari shrinks innerHeight on scroll", () => {
  const viewport = installVisualViewport();
  const originalInnerHeight = Object.getOwnPropertyDescriptor(
    window,
    "innerHeight",
  );
  const originalClientHeight = Object.getOwnPropertyDescriptor(
    document.documentElement,
    "clientHeight",
  );
  const input = document.createElement("input");
  const view = render(<KeyboardState />);

  try {
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      value: 549,
    });
    // iOS Safari shrinks `window.innerHeight` by `scrollY` (here 200px) while
    // `documentElement.clientHeight` keeps the full layout viewport height.
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 349,
    });
    document.body.append(input);
    act(() => input.focus());
    act(() => {
      const vv = window.visualViewport as unknown as {
        height: number;
        dispatchEvent: (event: Event) => boolean;
      };
      vv.height = 314;
      vv.dispatchEvent(new Event("resize"));
    });
    expect(view.getByText("true")).toBeTruthy();

    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 549,
    });
    act(() => {
      const vv = window.visualViewport as unknown as {
        height: number;
        dispatchEvent: (event: Event) => boolean;
      };
      vv.height = 549;
      vv.dispatchEvent(new Event("resize"));
    });
    expect(view.getByText("false")).toBeTruthy();
  } finally {
    input.remove();
    view.unmount();
    viewport.restore();
    if (originalInnerHeight) {
      Object.defineProperty(window, "innerHeight", originalInnerHeight);
    } else {
      Reflect.deleteProperty(window, "innerHeight");
    }
    if (originalClientHeight) {
      Object.defineProperty(
        document.documentElement,
        "clientHeight",
        originalClientHeight,
      );
    } else {
      Reflect.deleteProperty(document.documentElement, "clientHeight");
    }
  }
});
