import { afterEach, expect, test } from "bun:test";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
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
