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
    request: req1,
    type: "load",
  });
  state = transitionDevicesState(state, { request: req2, type: "load" });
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
    transitionDevicesState(state, { request: Symbol("load-3"), type: "load" }),
  ).toBe(state);
  expect(transitionDevicesState(state, { type: "scope-reset" }).status).toBe(
    "loading",
  );

  // Stale rename-finished is ignored; matching one settles cleanly.
  expect(
    transitionDevicesState(state, {
      error: "stale",
      request: Symbol("stale-rename"),
      type: "rename-finished",
    }),
  ).toBe(state);
  state = transitionDevicesState(state, {
    error: null,
    request: renameReq,
    type: "rename-finished",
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
    type: "remove-finished",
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
    transitionDevicesState(state, { request: Symbol("load"), type: "load" }),
  ).toBe(state);
  expect(
    transitionDevicesState(state, {
      error: null,
      request: Symbol("stale"),
      type: "describe-finished",
    }),
  ).toBe(state);
  state = transitionDevicesState(state, {
    error: "Could not update device: offline",
    request: save,
    type: "describe-finished",
  });
  expect(state).toMatchObject({
    error: "Could not update device: offline",
    mutation: { status: "idle" },
    status: "ready",
  });
});
