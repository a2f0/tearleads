import { expect, test } from "bun:test";
import {
  transitionVault,
  type VaultEvent,
  type VaultLifecycle,
  vaultOpenRefusal,
} from "../../../test/helpers/engine/nativeTestEngineVaultMachine";

type Host = "first" | "second";
type State = VaultLifecycle<Host>;

const idle: State = { status: "idle" };

function run(
  state: State,
  reopenable: boolean,
  ...events: VaultEvent<Host>[]
): State {
  return events.reduce(
    (current, event) => transitionVault(current, event, reopenable),
    state,
  );
}

test("a reopenable vault returns to idle when its engine closes, and an in-memory one is spent", () => {
  const closed = Promise.resolve();
  const open = run(idle, true, { host: "first", type: "engineOpened" });
  expect(open).toEqual({ host: "first", status: "open" });
  expect(vaultOpenRefusal(open)).toBe("held");

  const closing = run(open, true, {
    closed,
    host: "first",
    type: "closeStarted",
  });
  expect(closing).toEqual({ closed, host: "first", status: "closing" });
  expect(vaultOpenRefusal(closing)).toBe("held");

  const reopenable = run(closing, true, {
    host: "first",
    type: "engineClosed",
  });
  expect(reopenable).toEqual(idle);
  expect(vaultOpenRefusal(reopenable)).toBeNull();

  const spent = run(closing, false, { host: "first", type: "engineClosed" });
  expect(spent).toEqual({ status: "spent" });
  expect(vaultOpenRefusal(spent)).toBe("spent");
  // A spent vault stays spent: it has no engine to open, close or wait for.
  expect(run(spent, false, { host: "second", type: "engineOpened" })).toBe(
    spent,
  );
});

test("an engine that closes without its client's close frees the vault", () => {
  expect(
    run(
      idle,
      true,
      { host: "first", type: "engineOpened" },
      { host: "first", type: "engineClosed" },
    ),
  ).toEqual(idle);
});

test("an earlier client closing again cannot move the vault its successor holds", () => {
  const secondClosed = new Promise<void>(() => {});
  const secondClosing = run(
    idle,
    true,
    { host: "first", type: "engineOpened" },
    { closed: Promise.resolve(), host: "first", type: "closeStarted" },
    { host: "first", type: "engineClosed" },
    { host: "second", type: "engineOpened" },
    { closed: secondClosed, host: "second", type: "closeStarted" },
  );
  expect(secondClosing).toEqual({
    closed: secondClosed,
    host: "second",
    status: "closing",
  });

  // The first client's repeated close would otherwise replace the promise
  // the next open waits on with one already settled.
  expect(
    run(secondClosing, true, {
      closed: Promise.resolve(),
      host: "first",
      type: "closeStarted",
    }),
  ).toBe(secondClosing);
  expect(
    run(secondClosing, true, { host: "first", type: "engineClosed" }),
  ).toBe(secondClosing);

  const secondOpen = run(
    idle,
    true,
    { host: "first", type: "engineOpened" },
    { host: "first", type: "engineClosed" },
    { host: "second", type: "engineOpened" },
  );
  expect(
    run(secondOpen, true, {
      closed: Promise.resolve(),
      host: "first",
      type: "closeStarted",
    }),
  ).toBe(secondOpen);
  // A second engine cannot take a vault that is held.
  expect(run(secondOpen, true, { host: "first", type: "engineOpened" })).toBe(
    secondOpen,
  );
});

test("a destroyed vault stays destroyed", () => {
  const destroyed = run(
    idle,
    true,
    { host: "first", type: "engineOpened" },
    { type: "destroyed" },
  );
  expect(destroyed).toEqual({ status: "destroyed" });
  expect(vaultOpenRefusal(destroyed)).toBe("destroyed");
  expect(
    run(
      destroyed,
      true,
      { host: "first", type: "engineClosed" },
      { host: "second", type: "engineOpened" },
    ),
  ).toBe(destroyed);
});
