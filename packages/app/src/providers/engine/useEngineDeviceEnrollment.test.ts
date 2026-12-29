import { afterEach, expect, test } from "bun:test";
import type {
  EngineClientCommand,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createWorkflowTransportHarness } from "../../../test/helpers/engineIntegrationHarness";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import { useEngineDeviceEnrollment } from "./useEngineDeviceEnrollment";

afterEach(cleanup);

test("a record that was read before the reads were off does not count when they are on again", async () => {
  let enrollment: { status: string } | null = null;
  const { client } = createFakeEngineClient({
    dispatch: async () =>
      ({
        enrollment,
        kind: "deviceEnrollment",
      }) as unknown as EngineClientCommandResult,
  });
  const seen: unknown[] = [];
  const view = renderHook(
    ({ enabled }) => {
      const state = useEngineDeviceEnrollment({
        apiBaseUrl: "https://api.test",
        enabled,
        engineClient: client,
        userId: "user",
      });
      seen.push([state.loaded, state.enrollment?.status ?? null]);
    },
    { initialProps: { enabled: true } },
  );
  const settle = () => act(async () => undefined);
  await settle();
  expect(seen.at(-1)).toEqual([true, null]);
  view.rerender({ enabled: false });
  await settle();
  enrollment = { status: "enrolled" };
  seen.length = 0;
  view.rerender({ enabled: true });
  await settle();
  expect(seen).toEqual([
    [false, null],
    [true, "enrolled"],
  ]);
});

test("refreshes enrollment when a runtime slice invalidation arrives while the runtime slice is cold", async () => {
  let enrollment: Record<string, unknown> | null = null;
  let releaseRuntimeSnapshot!: () => void;
  const runtimeSnapshotGate = new Promise<void>((resolve) => {
    releaseRuntimeSnapshot = resolve;
  });
  const harness = createWorkflowTransportHarness({
    onCommand: async (command) => {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment,
          kind: "deviceEnrollment",
        } as unknown as EngineClientCommandResult;
      }
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "runtime"
      ) {
        await runtimeSnapshotGate;
        return {
          kind: "sliceSnapshot",
          snapshot: {
            revision: 2,
            slice: "runtime",
            state: {
              authenticated: true,
              defaultOrganizationId: "org-1",
              organizationId: "org-1",
              rootContainerId: "root-1",
              userId: "user-1",
            },
          },
        } as unknown as EngineClientCommandResult;
      }
      return { kind: "closed" };
    },
  });

  try {
    const view = renderHook(() =>
      useEngineDeviceEnrollment({
        apiBaseUrl: "https://api.test",
        enabled: true,
        engineClient: harness.client,
        userId: "user-1",
      }),
    );

    await waitFor(() => {
      expect(view.result.current.loaded).toBe(true);
    });
    expect(view.result.current.enrollment).toBeNull();

    // Enrollment commits and invalidates "runtime" before the cold runtime
    // slice finishes its first hydration fetch.
    enrollment = {
      chainStateHash: "hash-1",
      chainVersion: 1,
      contactsSystemSlotV2:
        "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      deviceId: "dev-1",
      identityTrustDomain: "https://api.test",
      keyEpochCount: 1,
      status: "enrolled",
      updatedAt: "2026-12-29T00:00:00Z",
      userId: "user-1",
    };
    await act(async () => {
      harness.emitInvalidate(["runtime"]);
      releaseRuntimeSnapshot();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.result.current.enrollment?.status).toBe("enrolled");
    });
    expect(view.result.current.enrollment?.contactsSystemSlotV2).toBe(
      "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
  } finally {
    releaseRuntimeSnapshot();
    await harness.client.close();
  }
});

test("allowAnyUser reads persisted enrollment with an empty userId when userId is absent", async () => {
  const dispatched: EngineClientCommand[] = [];
  const { client } = createFakeEngineClient({
    dispatch: async (command) => {
      dispatched.push(command);
      return {
        enrollment: {
          chainStateHash: "hash-1",
          chainVersion: 1,
          contactsSystemSlotV2:
            "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          deviceId: "dev-paired",
          identityTrustDomain: "https://api.test",
          keyEpochCount: 1,
          status: "enrolled",
          updatedAt: "2026-12-29T00:00:00Z",
          userId: "user-1",
        },
        kind: "deviceEnrollment",
      } as unknown as EngineClientCommandResult;
    },
  });

  const withoutFlag = renderHook(() =>
    useEngineDeviceEnrollment({
      apiBaseUrl: "https://api.test",
      enabled: true,
      engineClient: client,
      userId: null,
    }),
  );
  await act(async () => undefined);
  expect(withoutFlag.result.current).toEqual({
    enrollment: null,
    loaded: true,
  });
  expect(dispatched).toEqual([]);

  const withFlag = renderHook(() =>
    useEngineDeviceEnrollment({
      allowAnyUser: true,
      apiBaseUrl: "https://api.test",
      enabled: true,
      engineClient: client,
      userId: null,
    }),
  );
  await waitFor(() => {
    expect(withFlag.result.current.enrollment?.status).toBe("enrolled");
  });
  expect(dispatched).toEqual([
    {
      identityTrustDomain: "https://api.test",
      method: "getDeviceEnrollment",
      userId: "",
    },
  ]);
});

test("keeps a loaded enrollment when session restoration populates the matching userId", async () => {
  const dispatchedUserIds: string[] = [];
  const enrollment = {
    chainStateHash: "hash-1",
    chainVersion: 1,
    contactsSystemSlotV2: "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc",
    deviceId: "dev-paired",
    identityTrustDomain: "https://api.test",
    keyEpochCount: 1,
    status: "enrolled",
    updatedAt: "2026-12-29T00:00:00Z",
    userId: "user-1",
  };
  const { client } = createFakeEngineClient({
    dispatch: async (command) => {
      if (command.method === "getDeviceEnrollment") {
        dispatchedUserIds.push(command.userId);
      }
      return {
        enrollment,
        kind: "deviceEnrollment",
      } as unknown as EngineClientCommandResult;
    },
  });

  const seen: Array<[boolean, string | null]> = [];
  const view = renderHook(
    ({ userId }: { readonly userId: string | null }) => {
      const state = useEngineDeviceEnrollment({
        allowAnyUser: true,
        apiBaseUrl: "https://api.test",
        enabled: true,
        engineClient: client,
        userId,
      });
      seen.push([state.loaded, state.enrollment?.contactsSystemSlotV2 ?? null]);
      return state;
    },
    { initialProps: { userId: null as string | null } },
  );

  await waitFor(() => {
    expect(view.result.current.enrollment?.status).toBe("enrolled");
  });
  seen.length = 0;

  view.rerender({ userId: "user-1" });
  await waitFor(() => {
    expect(dispatchedUserIds).toEqual(["", "user-1"]);
  });

  expect(seen).not.toContainEqual([false, null]);
  expect(view.result.current).toEqual({
    enrollment: expect.objectContaining({ userId: "user-1" }),
    loaded: true,
  });
});
