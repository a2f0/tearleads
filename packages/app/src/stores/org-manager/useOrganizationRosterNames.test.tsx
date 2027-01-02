import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createDomainScope, type Tearleads } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createMemberNamesEngine,
  createRosterFixture,
} from "../../../test/helpers/org-manager/memberNamesEngine";
import * as IdentityEngine from "../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useOrganizationRosterNames } from "./useOrganizationRosterNames";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ME = "00000000-0000-4000-8000-00000000000a";
const ADA = "00000000-0000-4000-8000-00000000000b";

afterEach(() => {
  cleanup();
  mock.restore();
});

test("a superseded reload that fails neither fails the roster nor hides the newer one", async () => {
  const [first, second] = [0, 1].map(() =>
    Promise.withResolvers<ReadonlyMap<string, string>>(),
  );
  if (!first || !second) throw new Error("Expected two reads");
  const reads = [first.promise, second.promise];
  const engine = createMemberNamesEngine({
    readNames: () => reads.shift() ?? second.promise,
    readRoster: async () =>
      createRosterFixture(ORGANIZATION_ID, { [ADA]: "doc-ada", [ME]: null }),
  });
  spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
    engine.client,
  );
  const logError = mock(() => undefined);
  const tearleads = { logError } as unknown as Tearleads;
  const runtime = {
    auth: {
      authToken: "token",
      isAuthenticated: true,
      organizationId: ORGANIZATION_ID,
      userId: ME,
    },
    infra: { dbStatus: "ready", execSql: async () => [] },
    state: { domainScope: createDomainScope(), online: false },
  } as unknown as RuntimeSnapshot;
  spyOn(TearleadsProvider, "useTearleads").mockImplementation(() => tearleads);
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () => runtime,
  );
  const statuses: string[] = [];
  const view = renderHook(() => {
    const state = useOrganizationRosterNames({
      enabled: true,
      failureMessage: "Failed to load the roster",
    });
    statuses.push(state.status);
    return state;
  });
  await waitFor(() => expect(engine.readNames).toHaveBeenCalledTimes(1));

  // A profile changes while the first read is pending, starting a second.
  act(() => engine.rename(ADA, "Ada Lovelace"));
  expect(engine.readNames).toHaveBeenCalledTimes(2);
  await act(async () => first.reject(new Error("database busy")));
  await act(async () => second.resolve(new Map([[ADA, "Ada Lovelace"]])));

  await waitFor(() => expect(view.result.current.status).toBe("ready"));
  expect(statuses).not.toContain("failed");
  expect(logError).toHaveBeenCalledTimes(1);
});
