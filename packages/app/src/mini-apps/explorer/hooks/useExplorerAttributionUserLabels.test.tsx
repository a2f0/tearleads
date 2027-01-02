import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createMemberNamesEngine,
  createRosterFixture,
} from "../../../../test/helpers/org-manager/memberNamesEngine";
import * as IdentityEngine from "../../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { useExplorerAttributionUserLabels } from "./useExplorerAttributionUserLabels";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ADA = "00000000-0000-4000-8000-000000000002";

afterEach(() => {
  cleanup();
  mock.restore();
});

function appData(
  input: {
    readonly dbStatus?: string;
    readonly domainScope?: object;
    readonly isAuthenticated?: boolean;
    readonly userId?: string;
  } = {},
): RuntimeSnapshot {
  return {
    auth: {
      authToken: "token",
      isAuthenticated: input.isAuthenticated ?? true,
      organizationId: ORGANIZATION_ID,
      userId: input.userId ?? "viewer-user-id",
    },
    infra: { dbStatus: input.dbStatus ?? "ready" },
    state: { domainScope: input.domainScope ?? {} },
  } as unknown as RuntimeSnapshot;
}

interface Props {
  readonly appData: RuntimeSnapshot;
  readonly enabled: boolean;
  readonly projection: OrganizationDirectoryAndGroups | null;
  readonly revision: number;
}

const rosterWith = (profileDocumentId: string) =>
  createRosterFixture(ORGANIZATION_ID, { [ADA]: profileDocumentId });

/** Shows Ada's label on a device with this engine. */
function showLabels(
  engine: ReturnType<typeof createMemberNamesEngine>,
  initial: Partial<Props> = {},
) {
  const logError = mock(() => undefined);
  spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
    engine.client,
  );
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    logError,
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);
  let props: Props = {
    appData: appData(),
    enabled: true,
    projection: rosterWith("profile-1"),
    revision: 1,
    ...initial,
  };
  const view = renderHook(
    (current: Props) =>
      useExplorerAttributionUserLabels({
        appData: current.appData,
        enabled: current.enabled,
        readModelProjection: current.projection,
        readModelRevision: current.revision,
      }),
    { initialProps: props },
  );
  const label = () => view.result.current(ADA);
  return {
    label,
    logError,
    shows: (name: string) => waitFor(() => expect(label()).toBe(name)),
    update(patch: Partial<Props>) {
      props = { ...props, ...patch };
      view.rerender(props);
    },
  };
}

test("one read names a whole roster, and asks for no sync", async () => {
  const userIds = Array.from({ length: 59 }, (_, index) => `user-${index}`);
  const engine = createMemberNamesEngine();
  const { label } = showLabels(engine, {
    projection: createRosterFixture(
      ORGANIZATION_ID,
      Object.fromEntries(userIds.map((id) => [id, `profile-${id}`])),
    ),
  });
  await waitFor(() => expect(engine.readNames).toHaveBeenCalledTimes(1));

  expect(engine.readNames).toHaveBeenCalledWith(userIds);
  expect(engine.readRoster).not.toHaveBeenCalled();
  expect(engine.countSyncs()).toBe(0);
  expect(label()).toBeNull();
});

test("a changed contact reads the names again, a changed group does not", async () => {
  const engine = createMemberNamesEngine({ names: { [ADA]: "Ada" } });
  const { shows, update } = showLabels(engine);
  await shows("Ada");

  update({
    projection: { ...rosterWith("profile-1"), readModelCursor: "cursor-2" },
    revision: 2,
  });
  await act(async () => undefined);
  expect(engine.readNames).toHaveBeenCalledTimes(1);

  act(() => engine.rename(ADA, "Ada Lovelace"));
  await shows("Ada Lovelace");
  expect(engine.readNames).toHaveBeenCalledTimes(2);
});

// Opening History or Document Info reads the roster this device holds, then
// the reconciled one arrives. Dropping the names in between showed every
// writer as a key id for as long as the second read took.
test("names read for the local roster stay while the reconciled roster binds the same profiles", async () => {
  const second = Promise.withResolvers<ReadonlyMap<string, string>>();
  const reads = [Promise.resolve(new Map([[ADA, "Ada"]])), second.promise];
  const engine = createMemberNamesEngine({
    readNames: () => reads.shift() ?? second.promise,
    readRoster: async () => rosterWith("profile-1"),
  });
  const { label, shows, update } = showLabels(engine, {
    projection: null,
    revision: 0,
  });
  await shows("Ada");

  update({ projection: rosterWith("profile-1"), revision: 1 });
  expect(label()).toBe("Ada");
  await waitFor(() => expect(engine.readNames).toHaveBeenCalledTimes(2));
  expect(label()).toBe("Ada");
  second.resolve(new Map([[ADA, "Ada Lovelace"]]));
  await shows("Ada Lovelace");

  // A roster that binds another profile drops the name at once.
  update({ projection: rosterWith("profile-2"), revision: 2 });
  expect(label()).toBeNull();
});

test("a name leaves with its member, and while labels are turned off", async () => {
  const engine = createMemberNamesEngine({ names: { [ADA]: "Ada" } });
  const { label, shows, update } = showLabels(engine);
  await shows("Ada");

  update({ enabled: false });
  expect(label()).toBeNull();
  update({ enabled: true });
  await shows("Ada");

  update({ projection: createRosterFixture(ORGANIZATION_ID, {}), revision: 2 });
  expect(label()).toBeNull();
  update({ projection: null, revision: 3 });
  expect(label()).toBeNull();
  act(() => engine.rename(ADA, "Must Stay Hidden"));
  await act(async () => undefined);
  expect(label()).toBeNull();
  expect(engine.readNames).toHaveBeenCalledTimes(2);
});

test("auth, database, identity, and domain transitions never render stale names", async () => {
  const engine = createMemberNamesEngine({ names: { [ADA]: "Ada" } });
  const domainScope = {};
  const { label, shows, update } = showLabels(engine, {
    appData: appData({ domainScope, userId: "viewer-a" }),
  });
  await shows("Ada");

  const signedOut = { domainScope, isAuthenticated: false, userId: "viewer-a" };
  update({ appData: appData(signedOut) });
  expect(label()).toBeNull();
  const opening = { dbStatus: "loading", domainScope, userId: "viewer-b" };
  update({ appData: appData(opening) });
  expect(label()).toBeNull();
  update({ appData: appData({ domainScope: {}, userId: "viewer-b" }) });
  expect(label()).toBeNull();
  await shows("Ada");
  expect(engine.readNames).toHaveBeenCalledTimes(2);
});

test("a read that ends after signing out shows nothing", async () => {
  const pending = Promise.withResolvers<ReadonlyMap<string, string>>();
  const engine = createMemberNamesEngine({ readNames: () => pending.promise });
  const { label, logError, update } = showLabels(engine);
  await waitFor(() => expect(engine.readNames).toHaveBeenCalledTimes(1));

  update({ appData: appData({ isAuthenticated: false }) });
  await act(async () => pending.resolve(new Map([[ADA, "Too Late"]])));
  expect(label()).toBeNull();
  expect(logError).not.toHaveBeenCalled();
});

test("a failed read is logged and leaves the member unnamed", async () => {
  const failure = new Error("local projection failed");
  const { label, logError } = showLabels(
    createMemberNamesEngine({ readNames: () => Promise.reject(failure) }),
  );
  await waitFor(() => expect(logError).toHaveBeenCalledTimes(1));
  expect(logError).toHaveBeenCalledWith(
    "Failed to load local explorer attribution roster display names",
    failure,
  );
  expect(label()).toBeNull();
});
