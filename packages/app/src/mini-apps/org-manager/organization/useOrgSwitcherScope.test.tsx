import { afterEach, expect, mock, test } from "bun:test";
import type {
  SessionContext,
  SessionCreateOrganizationResult,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import {
  CREATED_ORGANIZATION,
  ORGANIZATION_A,
  ORGANIZATION_B,
  renderLoadedOrgSwitcher,
} from "../../../../test/helpers/org-manager/organizationSwitcher";

afterEach(() => cleanup());

test("ignores organization creation after its session scope is invalidated", async () => {
  const provisioned = createDeferred<SessionCreateOrganizationResult | null>();
  const listLocalOrganizations = mock(async () => [ORGANIZATION_A]);
  const provisionOrganization = mock(() => provisioned.promise);
  const setSessionContext = mock((_context: SessionContext) => {});
  const view = await renderLoadedOrgSwitcher({
    listLocalOrganizations,
    provisionOrganization,
    setSessionContext,
  });

  let creation: Promise<void> | undefined;
  act(() => {
    creation = view.result.current.createOrganization("Beta");
  });
  await waitFor(() => expect(view.result.current.creating).toBe(true));
  // Invalidate only once provisioning is in flight, so the stale completion
  // below is really exercised (it starts after the busy state paints).
  await waitFor(() => expect(provisionOrganization).toHaveBeenCalledTimes(1));

  view.update({ databaseReady: false, operationScopeKey: "session-b" });
  await waitFor(() => expect(view.result.current.creating).toBe(false));
  await act(async () => {
    provisioned.resolve(CREATED_ORGANIZATION);
    await creation;
  });

  expect(setSessionContext).toHaveBeenCalledTimes(0);
  expect(view.result.current.organizations).not.toContainEqual(ORGANIZATION_B);
});

test("does not provision when the scope is invalidated before the busy state paints", async () => {
  const frames: FrameRequestCallback[] = [];
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };
  try {
    const provisionOrganization = mock(async () => CREATED_ORGANIZATION);
    const listLocalOrganizations = mock(async () => [ORGANIZATION_A]);
    const setSessionContext = mock((_context: SessionContext) => {});
    const view = await renderLoadedOrgSwitcher({
      listLocalOrganizations,
      provisionOrganization,
      setSessionContext,
    });

    let creation: Promise<void> | undefined;
    act(() => {
      creation = view.result.current.createOrganization("Beta");
    });
    await waitFor(() => expect(view.result.current.creating).toBe(true));
    view.update({ databaseReady: false, operationScopeKey: "session-b" });

    await act(async () => {
      for (const frame of frames.splice(0)) frame(performance.now());
      await creation;
    });
    expect(provisionOrganization).toHaveBeenCalledTimes(0);
    expect(setSessionContext).toHaveBeenCalledTimes(0);
  } finally {
    globalThis.requestAnimationFrame = originalRequestAnimationFrame;
  }
});
