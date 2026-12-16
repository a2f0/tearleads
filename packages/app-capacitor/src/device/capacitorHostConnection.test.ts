import { afterEach, expect, mock, test } from "bun:test";

const fixture: {
  listeners: {
    networkStatusChange?: () => void;
    pause?: () => void;
    resume?: () => void;
  };
  removed: number;
} = {
  listeners: {},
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

mock.module("@capacitor/app", () => ({ App: { addListener } }));
mock.module("@capacitor/network", () => ({ Network: { addListener } }));

const { subscribeCapacitorHostConnection } = await import(
  "./capacitorHostConnection"
);

afterEach(() => {
  fixture.listeners = {};
  fixture.removed = 0;
});

test("reports native pause, resume, and network-path changes", async () => {
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });

  fixture.listeners.pause?.();
  fixture.listeners.resume?.();
  fixture.listeners.networkStatusChange?.();
  expect(events).toEqual(["suspended", "resumed", "path-changed"]);

  unsubscribe();
  fixture.listeners.pause?.();
  await Promise.resolve();
  expect(events).toHaveLength(3);
  expect(fixture.removed).toBe(3);
});
