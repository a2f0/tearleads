import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook } from "@testing-library/react";
import { AppHostConfigTestWrapper } from "../../../../test/helpers/appHostConfigWrapper";
import { createDeferred } from "../../../../test/helpers/deferred";
import * as engineHost from "../../../providers/engine/EngineProvider";
import * as pairingInitiator from "../../../providers/engine/enginePairingInitiator";
import * as sdk from "../../../providers/sdk/TearleadsProvider";
import type { PairThisDeviceEvent } from "./pairThisDeviceState";
import { useStartPairingEffect } from "./useStartPairingEffect";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

const request = Symbol("start");
const pairing = {
  expiresAt: "2026-12-04T12:00:00.000Z",
  pairingId: "pairing-1",
  sasCode: "ABCD-EFGH",
  token: "tearleads-pair:v1:token",
};

/**
 * Starts a pairing on an install without an identity, which opens an engine
 * client for the pairing alone. The server answers once `answer` is called.
 */
async function startOnFreshInstall() {
  const answered =
    createDeferred<engineWorkflows.EngineStartDevicePairingOutcome>();
  const close = mock(async () => undefined);
  const client = { close } as unknown as EngineClient;
  const host = {
    lifecycleSnapshot: { hasLifecycleOwner: true },
    state: { status: "idle" },
  };
  const spies = [
    spyOn(engineHost, "useOptionalEngineHost").mockReturnValue(host as never),
    spyOn(sdk, "useTearleads").mockReturnValue({
      session: { isAuthenticated: false },
    } as never),
    spyOn(
      pairingInitiator,
      "openEphemeralPairingEngineClient",
    ).mockResolvedValue(client),
    spyOn(engineWorkflows, "startEngineDevicePairing").mockReturnValue(
      answered.promise,
    ),
  ];
  const cancelPairing = spyOn(
    engineWorkflows,
    "cancelEngineDevicePairing",
  ).mockResolvedValue(undefined);
  for (const spy of [...spies, cancelPairing]) {
    restorers.push(() => spy.mockRestore());
  }

  const openClients = { current: new Set<EngineClient>() };
  const clientByPairing = {
    current: new Map<string, EngineClient | null>(),
  };
  const events: PairThisDeviceEvent[] = [];
  const dispatch = (event: PairThisDeviceEvent) => events.push(event);
  const state = { request, status: "starting" } as const;
  const { unmount } = renderHook(
    () => useStartPairingEffect(state, dispatch, clientByPairing, openClients),
    { wrapper: AppHostConfigTestWrapper },
  );
  await act(async () => {});
  expect([...openClients.current]).toEqual([client]);

  return {
    answer: (outcome: engineWorkflows.EngineStartDevicePairingOutcome) =>
      act(async () => answered.resolve(outcome)),
    cancelPairing,
    client,
    clientByPairing,
    close,
    events,
    openClients,
    unmount,
  };
}

test("a started pairing keeps the engine client that was opened for it", async () => {
  const start = await startOnFreshInstall();
  await start.answer({ pairing, status: "started" });

  expect(start.events).toEqual([{ pairing, request, type: "started" }]);
  expect(start.clientByPairing.current.get("pairing-1")).toBe(start.client);
  expect(start.openClients.current.size).toBe(1);
  expect(start.close).not.toHaveBeenCalled();
});

test("a pairing that cannot start closes its engine client", async () => {
  const start = await startOnFreshInstall();
  await start.answer({ reason: "offline", status: "unavailable" });

  expect(start.events).toEqual([
    {
      message: "Could not start device pairing: offline",
      request,
      type: "start-failed",
    },
  ]);
  expect(start.openClients.current.size).toBe(0);
  expect(start.close).toHaveBeenCalledTimes(1);
});

test("a pairing that starts after the panel is gone is cancelled, then its client closes", async () => {
  const start = await startOnFreshInstall();
  start.unmount();
  start.cancelPairing.mockImplementation(async () => {
    expect(start.close).not.toHaveBeenCalled();
  });
  await start.answer({ pairing, status: "started" });

  expect(start.events).toEqual([]);
  expect(start.cancelPairing).toHaveBeenCalledWith(start.client, "pairing-1");
  expect(start.openClients.current.size).toBe(0);
  expect(start.close).toHaveBeenCalledTimes(1);
});
