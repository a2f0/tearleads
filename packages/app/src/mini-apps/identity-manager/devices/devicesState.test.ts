import { expect, test } from "bun:test";
import type { UserDeviceSummary } from "@tearleads/client-sdk";
import {
  createInitialDevicesState,
  transitionDevicesState,
} from "./devicesState";

const laptop: UserDeviceSummary = {
  addedAt: "2026-12-04T01:00:00.000Z",
  descriptor: null,
  deviceId: "11111111-1111-4111-8111-111111111111",
  isThisInstall: true,
  label: "MacBook Pro",
};

test("load ignores stale requests and does not interrupt in-flight mutations", () => {
  const req1 = Symbol("load-1");
  const req2 = Symbol("load-2");
  let state = transitionDevicesState(createInitialDevicesState(), {
    error: null,
    request: req1,
    type: "load",
  });
  state = transitionDevicesState(state, {
    error: null,
    request: req2,
    type: "load",
  });
  // Stale load-1 response is ignored.
  state = transitionDevicesState(state, {
    devices: [],
    request: req1,
    type: "loaded",
  });
  expect(state.status).toBe("loading");

  state = transitionDevicesState(state, {
    devices: [laptop],
    request: req2,
    type: "loaded",
  });
  expect(state).toEqual({
    devices: [laptop],
    error: null,
    mutation: { status: "idle" },
    status: "ready",
  });

  // Start renaming and verify draft survives into renaming state.
  state = transitionDevicesState(state, {
    deviceId: laptop.deviceId,
    initialLabel: "MacBook Pro",
    type: "start-rename",
  });
  state = transitionDevicesState(state, {
    draft: "Work Laptop",
    type: "change-draft",
  });
  const renameReq = Symbol("rename");
  state = transitionDevicesState(state, {
    request: renameReq,
    type: "submit-rename",
  });
  expect(state).toEqual({
    devices: [laptop],
    error: null,
    mutation: {
      deviceId: laptop.deviceId,
      draft: "Work Laptop",
      request: renameReq,
      status: "renaming",
    },
    status: "ready",
  });

  // Cancel and load are both ignored while renaming is in flight,
  // while scope-reset clears the state cleanly.
  expect(transitionDevicesState(state, { type: "cancel-mutation" })).toBe(
    state,
  );
  expect(
    transitionDevicesState(state, {
      error: null,
      request: Symbol("load-3"),
      type: "load",
    }),
  ).toBe(state);
  expect(transitionDevicesState(state, { type: "scope-reset" }).status).toBe(
    "loading",
  );

  // A stale finish is ignored; the matching one settles cleanly.
  expect(
    transitionDevicesState(state, {
      error: "stale",
      request: Symbol("stale-rename"),
      type: "mutation-finished",
    }),
  ).toBe(state);
  state = transitionDevicesState(state, {
    error: null,
    request: renameReq,
    type: "mutation-finished",
  });
  expect(state).toEqual({
    devices: [laptop],
    error: null,
    mutation: { status: "idle" },
    status: "ready",
  });
});

test("remove confirmation allows cancel before submit and blocks cancel while removing", () => {
  const loadReq = Symbol("load");
  let state = transitionDevicesState(
    transitionDevicesState(createInitialDevicesState(), {
      error: null,
      request: loadReq,
      type: "load",
    }),
    { devices: [laptop], request: loadReq, type: "loaded" },
  );

  state = transitionDevicesState(state, {
    device: laptop,
    type: "request-remove",
  });
  expect(
    transitionDevicesState(state, { type: "cancel-mutation" }),
  ).toMatchObject({ mutation: { status: "idle" } });

  const removeReq = Symbol("remove");
  state = transitionDevicesState(state, {
    request: removeReq,
    type: "confirm-remove",
  });
  expect(transitionDevicesState(state, { type: "cancel-mutation" })).toBe(
    state,
  );
  state = transitionDevicesState(state, {
    error: "Offline",
    request: removeReq,
    type: "mutation-finished",
  });
  expect(state).toEqual({
    devices: [laptop],
    error: "Offline",
    mutation: { status: "idle" },
    status: "ready",
  });
});

test("editing a descriptor saves once, ignores a stale finish, and holds while saving", () => {
  const load = Symbol("load");
  let state = transitionDevicesState(
    transitionDevicesState(createInitialDevicesState(), {
      error: null,
      request: load,
      type: "load",
    }),
    { devices: [laptop], request: load, type: "loaded" },
  );
  state = transitionDevicesState(state, {
    deviceId: laptop.deviceId,
    initialDraft: { os: "", platform: null },
    type: "start-describe",
  });
  // Only one mutation at a time: a rename cannot start over the edit.
  expect(
    transitionDevicesState(state, {
      deviceId: laptop.deviceId,
      initialLabel: "",
      type: "start-rename",
    }),
  ).toBe(state);
  state = transitionDevicesState(state, {
    draft: { os: "macOS 26", platform: "desktop" },
    type: "change-descriptor-draft",
  });
  const save = Symbol("save");
  state = transitionDevicesState(state, {
    request: save,
    type: "submit-describe",
  });
  expect(state).toMatchObject({
    mutation: {
      deviceId: laptop.deviceId,
      draft: { os: "macOS 26", platform: "desktop" },
      request: save,
      status: "saving-descriptor",
    },
  });
  // Neither cancelling nor reloading interrupts the save.
  expect(transitionDevicesState(state, { type: "cancel-mutation" })).toBe(
    state,
  );
  expect(
    transitionDevicesState(state, {
      error: null,
      request: Symbol("load"),
      type: "load",
    }),
  ).toBe(state);
  expect(
    transitionDevicesState(state, {
      error: null,
      request: Symbol("stale"),
      type: "mutation-finished",
    }),
  ).toBe(state);
  state = transitionDevicesState(state, {
    error: "Could not update device: offline",
    request: save,
    type: "mutation-finished",
  });
  expect(state).toMatchObject({
    error: "Could not update device: offline",
    mutation: { status: "idle" },
    status: "ready",
  });
});

test("a reload keeps the error that asked for it, and a finish needs its own request", () => {
  const load = Symbol("load");
  let state = transitionDevicesState(
    transitionDevicesState(createInitialDevicesState(), {
      error: null,
      request: load,
      type: "load",
    }),
    { devices: [laptop], request: load, type: "loaded" },
  );
  state = transitionDevicesState(state, {
    deviceId: laptop.deviceId,
    initialLabel: "MacBook Pro",
    type: "start-rename",
  });
  const rename = Symbol("rename");
  state = transitionDevicesState(state, {
    request: rename,
    type: "submit-rename",
  });
  // A second submit while renaming starts nothing.
  expect(
    transitionDevicesState(state, {
      request: Symbol("again"),
      type: "submit-rename",
    }),
  ).toBe(state);
  // Another mutation's finish, even with a busy state's shape, is ignored.
  expect(
    transitionDevicesState(state, {
      error: "stale",
      request: Symbol("remove"),
      type: "mutation-finished",
    }),
  ).toBe(state);

  // The device was removed elsewhere: the list is read again and the reason stays.
  const gone = "That device is no longer active.";
  state = transitionDevicesState(state, {
    error: gone,
    request: rename,
    type: "mutation-finished",
  });
  const reload = Symbol("reload");
  state = transitionDevicesState(state, {
    error: gone,
    request: reload,
    type: "load",
  });
  expect(state).toEqual({
    devices: [laptop],
    error: gone,
    request: reload,
    status: "loading",
  });
  expect(
    transitionDevicesState(state, {
      devices: [],
      request: reload,
      type: "loaded",
    }),
  ).toEqual({
    devices: [],
    error: gone,
    mutation: { status: "idle" },
    status: "ready",
  });
  // A failed reload keeps it, since it says what the user has to do.
  const failed = {
    message: "Could not load account devices.",
    request: reload,
    type: "load-failed",
  } as const;
  expect(transitionDevicesState(state, failed)).toMatchObject({
    error: gone,
    status: "ready",
  });
  // Without one, the failure itself is the news.
  expect(
    transitionDevicesState({ ...state, error: null }, failed),
  ).toMatchObject({ error: failed.message, status: "ready" });
});
