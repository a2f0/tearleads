import { expect, test } from "bun:test";
import type { EngineClient } from "../../engine";
import { createClientListeners } from "./clientListeners";

const aClient = () => ({}) as unknown as EngineClient;

test("a change is told to each listener of its client, whatever the others do", () => {
  const listeners = createClientListeners<[change: string]>();
  const [client, other] = [aClient(), aClient()];
  const heard: string[] = [];
  const stop = listeners.subscribe(client, (change) => {
    heard.push(`first ${change}`);
    stop();
    listeners.subscribe(client, () => heard.push("late"));
    throw new Error("listener failed");
  });
  listeners.subscribe(client, (change) => heard.push(`second ${change}`));
  listeners.subscribe(other, () => heard.push("other"));

  listeners.notify(client, "one");
  expect(heard.splice(0)).toEqual(["first one", "second one"]);

  listeners.notify(client, "two");
  expect(heard.splice(0)).toEqual(["second two", "late"]);

  listeners.notify(aClient(), "three");
  expect(heard).toEqual([]);
});
