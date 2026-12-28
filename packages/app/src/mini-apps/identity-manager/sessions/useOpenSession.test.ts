import { afterEach, expect, test } from "bun:test";
import type { UserSession } from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { useOpenSession } from "./useIdentityManagerSessionList";

afterEach(cleanup);

function createSession(id: string): UserSession {
  return {
    createdAt: "2026-05-28T14:00:00.000Z",
    deviceId: null,
    id,
    ipAddresses: [],
    isCurrent: id === "current",
    lastActiveAt: "2026-05-28T14:05:00.000Z",
    lastActiveIp: null,
    signingKeyFingerprint: "b".repeat(64),
  };
}

type Params = Parameters<typeof useOpenSession>[0];

function renderOpenSession(initial: Partial<Params>) {
  let closed = 0;
  const base: Params = {
    canManageSessions: true,
    closeSession: () => {
      closed += 1;
    },
    sessionError: null,
    sessionId: "other",
    sessions: [],
  };
  const { rerender, result } = renderHook(useOpenSession, {
    initialProps: { ...base, ...initial },
  });
  return {
    closed: () => closed,
    status: () => result.current.status,
    update: (next: Partial<Params>) => rerender({ ...base, ...next }),
  };
}

const current = createSession("current");
const other = createSession("other");

test("a linked session waits for the list, then opens", () => {
  const view = renderOpenSession({});
  expect(view.status()).toBe("loading");
  view.update({ sessions: [current, other] });
  expect(view.status()).toBe("open");
  expect(view.closed()).toBe(0);
});

test("a session that has ended returns to the list", () => {
  const view = renderOpenSession({ sessions: [current, other] });
  view.update({ sessions: [current] });
  expect(view.status()).toBe("closed");
  expect(view.closed()).toBe(1);
});

test("each ended session a link names returns to the list", () => {
  const view = renderOpenSession({ sessions: [current] });
  view.update({ sessionId: "another", sessions: [current] });
  expect(view.closed()).toBe(2);
});

test.each<[string, Partial<Params>]>([
  ["the list failed to load", { sessionError: "Could not load." }],
  ["signed out", { canManageSessions: false }],
  ["signed out with a list", { canManageSessions: false, sessions: [current] }],
])("a linked session stays linked: %s", (_name, params) => {
  const view = renderOpenSession(params);
  expect(view.status()).toBe("closed");
  expect(view.closed()).toBe(0);
});

test("with no session linked, the list shows", () => {
  const view = renderOpenSession({ sessionId: null, sessions: [current] });
  expect(view.status()).toBe("closed");
  expect(view.closed()).toBe(0);
});
