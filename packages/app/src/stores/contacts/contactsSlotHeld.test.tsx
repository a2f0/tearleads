import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { useContactsSlotHeldWhileDeriving } from "./contactsSystemSlot";

afterEach(cleanup);

const EARLIER = "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CURRENT = "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

type Input = Parameters<typeof useContactsSlotHeldWhileDeriving>[0];

function renderHeldSlot(initialProps: Input) {
  return renderHook((props: Input) => useContactsSlotHeldWhileDeriving(props), {
    initialProps,
  });
}

test("the Contacts folder stays on screen while the slot definitions are derived again", () => {
  // A first sign-in derives them twice in a moment: when the account's
  // organization arrives, and when its keys do.
  const view = renderHeldSlot({
    deriving: false,
    identity: "bob",
    systemSlot: EARLIER,
  });
  expect(view.result.current).toBe(EARLIER);

  view.rerender({ deriving: true, identity: "bob", systemSlot: null });
  expect(view.result.current).toBe(EARLIER);
  view.rerender({ deriving: false, identity: "bob", systemSlot: EARLIER });
  view.rerender({ deriving: true, identity: "bob", systemSlot: null });
  expect(view.result.current).toBe(EARLIER);

  // The new definitions decide as soon as they are there.
  view.rerender({ deriving: false, identity: "bob", systemSlot: CURRENT });
  expect(view.result.current).toBe(CURRENT);
  view.rerender({ deriving: true, identity: "bob", systemSlot: null });
  expect(view.result.current).toBe(CURRENT);
});

test("a slot is not held across identities, or once the definitions say there is none", () => {
  const view = renderHeldSlot({
    deriving: false,
    identity: "bob",
    systemSlot: EARLIER,
  });

  view.rerender({ deriving: true, identity: "alice", systemSlot: null });
  expect(view.result.current).toBeNull();
  view.rerender({ deriving: true, identity: null, systemSlot: null });
  expect(view.result.current).toBeNull();

  view.rerender({ deriving: false, identity: "bob", systemSlot: null });
  view.rerender({ deriving: true, identity: "bob", systemSlot: null });
  expect(view.result.current).toBeNull();
});

test("a slot held for one identity does not come back after another identity derived", () => {
  const view = renderHeldSlot({
    deriving: false,
    identity: "bob",
    systemSlot: EARLIER,
  });

  view.rerender({ deriving: true, identity: "alice", systemSlot: null });
  view.rerender({ deriving: true, identity: "bob", systemSlot: null });
  expect(view.result.current).toBeNull();
});
