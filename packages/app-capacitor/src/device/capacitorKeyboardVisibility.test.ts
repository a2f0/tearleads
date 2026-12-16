import { afterEach, expect, mock, test } from "bun:test";

const fixture: {
  listeners: {
    keyboardDidHide?: () => void;
    keyboardDidShow?: () => void;
  };
  platform: "android" | "ios";
  removed: number;
} = {
  listeners: {},
  platform: "ios",
  removed: 0,
};

function addListener(
  event: keyof (typeof fixture)["listeners"],
  listener: () => void,
) {
  fixture.listeners[event] = listener;
  return Promise.resolve({
    remove: () => {
      fixture.removed += 1;
      return Promise.resolve();
    },
  });
}

mock.module("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => fixture.platform },
}));
mock.module("@capacitor/keyboard", () => ({ Keyboard: { addListener } }));

const { subscribeCapacitorKeyboardVisibility } = await import(
  "./capacitorKeyboardVisibility"
);

afterEach(() => {
  fixture.listeners = {};
  fixture.platform = "ios";
  fixture.removed = 0;
});

test("reports native keyboard show and hide events on iOS", async () => {
  fixture.platform = "ios";
  const visibility: boolean[] = [];
  const unsubscribe = subscribeCapacitorKeyboardVisibility((visible) => {
    visibility.push(visible);
  });

  fixture.listeners.keyboardDidShow?.();
  fixture.listeners.keyboardDidShow?.();
  fixture.listeners.keyboardDidHide?.();
  expect(visibility).toEqual([true, false]);

  unsubscribe();
  fixture.listeners.keyboardDidShow?.();
  await Promise.resolve();
  expect(visibility).toEqual([true, false]);
  expect(fixture.removed).toBe(2);
});

test("reacts immediately to window keyboardWillShow/WillHide and deduplicates Did events on Android", () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const fakeWindow = new EventTarget();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: fakeWindow,
  });

  try {
    fixture.platform = "android";
    const visibility: boolean[] = [];
    const unsubscribe = subscribeCapacitorKeyboardVisibility((visible) => {
      visibility.push(visible);
    });

    fakeWindow.dispatchEvent(new Event("keyboardWillShow"));
    fakeWindow.dispatchEvent(new Event("keyboardDidShow"));
    fakeWindow.dispatchEvent(new Event("keyboardWillHide"));
    fakeWindow.dispatchEvent(new Event("keyboardDidHide"));
    expect(visibility).toEqual([true, false]);

    unsubscribe();
    fakeWindow.dispatchEvent(new Event("keyboardWillShow"));
    fakeWindow.dispatchEvent(new Event("keyboardDidShow"));
    expect(visibility).toEqual([true, false]);
    expect(fixture.removed).toBe(0);
  } finally {
    if (originalWindow) {
      Object.defineProperty(globalThis, "window", originalWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
});
