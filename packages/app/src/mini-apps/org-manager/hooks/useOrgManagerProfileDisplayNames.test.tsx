import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { OrganizationDirectory } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createMemberNamesEngine,
  createRosterFixture,
} from "../../../../test/helpers/org-manager/memberNamesEngine";
import * as IdentityEngine from "../../../providers/engine/useIdentityEngineClient";
import type {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useOrgManagerProfileDisplayNames } from "./useOrgManagerProfileDisplayNames";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ADA = "00000000-0000-4000-8000-000000000002";
const BOB = "00000000-0000-4000-8000-000000000003";
const VIEWER = "viewer-user-id";

afterEach(() => {
  cleanup();
  mock.restore();
});

const directory = (profiles: Readonly<Record<string, string | null>>) =>
  createRosterFixture(ORGANIZATION_ID, profiles).directory;

function runtime(
  input: {
    readonly dbStatus?: string;
    readonly domainScope?: object;
    readonly isAuthenticated?: boolean;
  } = {},
) {
  return {
    auth: {
      isAuthenticated: input.isAuthenticated ?? true,
      organizationId: ORGANIZATION_ID,
      userId: VIEWER,
    },
    infra: { dbStatus: input.dbStatus ?? "ready" },
    state: { domainScope: input.domainScope ?? {} },
  } as unknown as ReturnType<typeof useTearleadsRuntime>;
}

interface Props {
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly canLoad: boolean;
  readonly directory: OrganizationDirectory | null;
}

/** Shows the names of this directory, with Ada selected. */
function showNames(
  engine: ReturnType<typeof createMemberNamesEngine>,
  initial: Partial<Props>,
) {
  const logError = mock(() => undefined);
  const tearleads = { logError } as unknown as ReturnType<typeof useTearleads>;
  const selectedUserIdRef = { current: ADA };
  spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
    engine.client,
  );
  let props: Props = {
    appData: runtime(),
    canLoad: true,
    directory: null,
    ...initial,
  };
  const view = renderHook(
    (current: Props) =>
      useOrgManagerProfileDisplayNames({
        appData: current.appData,
        canLoadAuthenticatedOrgData: current.canLoad,
        directory: current.directory,
        selectedUserIdRef,
        tearleads,
      }),
    { initialProps: props },
  );
  const names = () =>
    Object.fromEntries(view.result.current.profileDisplayNamesByUserId);
  return {
    logError,
    names,
    setSelected: () => view.result.current.setSelectedProfileDisplayName,
    shows: (expected: Record<string, string>) =>
      waitFor(() => expect(names()).toEqual(expected)),
    update(patch: Partial<Props>) {
      props = { ...props, ...patch };
      view.rerender(props);
    },
  };
}

test("one read names the whole directory, once per set of profiles", async () => {
  const profiles = Object.fromEntries(
    Array.from({ length: 59 }, (_, index) => [`user-${index}`, `p-${index}`]),
  );
  const engine = createMemberNamesEngine();
  const { names, update } = showNames(engine, {
    directory: directory(profiles),
  });
  await waitFor(() => expect(engine.readNames).toHaveBeenCalledTimes(1));
  expect(engine.readNames).toHaveBeenCalledWith(Object.keys(profiles));
  expect(names()).toEqual({});

  update({ directory: directory(profiles) });
  await act(async () => undefined);
  expect(engine.readNames).toHaveBeenCalledTimes(1);
});

test("an unnamed member makes the engine sync once, and then has a name", async () => {
  const engine = createMemberNamesEngine();
  const { shows } = showNames(engine, {
    directory: directory({ [ADA]: "profile-ada", [BOB]: "profile-bob" }),
  });
  await waitFor(() => expect(engine.countSyncs()).toBe(1));

  act(() => engine.rename(ADA, "Ada"));
  await shows({ [ADA]: "Ada" });
  act(() => engine.rename(BOB, "Bob"));
  await shows({ [ADA]: "Ada", [BOB]: "Bob" });
  expect(engine.countSyncs()).toBe(1);
});

test("nothing syncs for a directory that is named, has no profile, or lacks only the user's own name", async () => {
  const engine = createMemberNamesEngine({ names: { [ADA]: "Ada" } });
  const { shows } = showNames(engine, {
    directory: directory({
      [ADA]: "profile-ada",
      [BOB]: null,
      [VIEWER]: "profile-viewer",
    }),
  });
  await shows({ [ADA]: "Ada" });
  expect(engine.countSyncs()).toBe(0);
});

test("a changed contact repaints, and a directory that is gone shows nobody", async () => {
  const engine = createMemberNamesEngine({ names: { [ADA]: "Ada" } });
  const { names, shows, update } = showNames(engine, {
    directory: directory({ [ADA]: "profile-1" }),
  });
  await shows({ [ADA]: "Ada" });
  act(() => engine.rename(ADA, "Ada Lovelace"));
  await shows({ [ADA]: "Ada Lovelace" });
  expect(engine.readNames).toHaveBeenCalledTimes(2);

  update({ directory: null });
  expect(names()).toEqual({});
  act(() => engine.rename(ADA, "Must Stay Hidden"));
  await act(async () => undefined);
  expect(names()).toEqual({});
  expect(engine.readNames).toHaveBeenCalledTimes(2);
});

test("scope loss clears names and selected-editor updates remain immediate", async () => {
  const engine = createMemberNamesEngine({ names: { [ADA]: "Ada" } });
  const domainScope = {};
  const { names, setSelected, shows, update } = showNames(engine, {
    appData: runtime({ domainScope }),
    directory: directory({ [ADA]: "profile-1" }),
  });
  await shows({ [ADA]: "Ada" });

  act(() => setSelected()(" Editor Name "));
  expect(names()).toEqual({ [ADA]: "Editor Name" });

  update({
    appData: runtime({ domainScope, isAuthenticated: false }),
    canLoad: false,
  });
  expect(names()).toEqual({});
  update({
    appData: runtime({ dbStatus: "loading", domainScope }),
    canLoad: true,
  });
  expect(names()).toEqual({});
  update({ appData: runtime() });
  expect(names()).toEqual({});
  await shows({ [ADA]: "Ada" });
  expect(engine.readNames).toHaveBeenCalledTimes(2);
});

test("unchanged member display names stay visible while another member's binding reloads", async () => {
  const second = Promise.withResolvers<ReadonlyMap<string, string>>();
  const first = new Map([
    [ADA, "Ada"],
    [BOB, "Bob Old"],
  ]);
  const reads = [Promise.resolve(first), second.promise];
  const engine = createMemberNamesEngine({
    readNames: () => reads.shift() ?? second.promise,
  });
  const before = { [ADA]: "profile-ada", [BOB]: "profile-bob" };
  const { names, setSelected, shows, update } = showNames(engine, {
    directory: directory(before),
  });
  await shows({ [ADA]: "Ada", [BOB]: "Bob Old" });

  // A fresh directory object with identical bindings must keep the setter stable.
  const initialSetter = setSelected();
  update({ directory: directory(before) });
  expect(setSelected()).toBe(initialSetter);

  // Ada stays visible (no flash to raw user ID); Bob's changed binding clears fail-closed.
  update({ directory: directory({ ...before, [BOB]: "profile-bob-2" }) });
  expect(names()).toEqual({ [ADA]: "Ada" });
  second.resolve(new Map([...first, [BOB, "Bob New"]]));
  await shows({ [ADA]: "Ada", [BOB]: "Bob New" });
});

test("a failed read is logged", async () => {
  const failure = new Error("database busy");
  const { logError, names } = showNames(
    createMemberNamesEngine({ readNames: () => Promise.reject(failure) }),
    { directory: directory({ [ADA]: "profile-1" }) },
  );
  await waitFor(() => expect(logError).toHaveBeenCalledTimes(1));
  expect(logError).toHaveBeenCalledWith(
    "Failed to load local organization roster display names",
    failure,
  );
  expect(names()).toEqual({});
});
