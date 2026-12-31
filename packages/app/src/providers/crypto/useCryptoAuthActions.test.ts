import { afterEach, expect, spyOn, test } from "bun:test";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { cleanup, renderHook } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import * as readyClient from "../engine/resolveReadyEngineClientForIdentity";
import { useCryptoAuthActions } from "./useCryptoAuthActions";

afterEach(cleanup);

test("a sign-in may add this device only if its caller says that a person asked", async () => {
  const twoFactor = {
    code: "123456",
    method: "totp",
    rememberDevice: false,
  } as const;
  const login = spyOn(engineWorkflows, "loginViaEngine").mockResolvedValue(
    true,
  );
  const ready = spyOn(
    readyClient,
    "resolveReadyEngineClientForIdentity",
  ).mockReturnValue(createFakeEngineClient().client);
  const tearleads = {
    identity: { signingFingerprint: null, signingKeyPair: {} },
  } as unknown as Parameters<typeof useCryptoAuthActions>[0];
  try {
    const { result } = renderHook(() =>
      useCryptoAuthActions(tearleads, async () => undefined, null, "/api"),
    );
    await result.current.login();
    await result.current.login({ addDevice: true });
    await result.current.loginWithChallenge("aa");
    await result.current.loginWithSecondFactor(twoFactor);
    await result.current.loginWithSecondFactor(twoFactor, { addDevice: true });
    expect(login.mock.calls.map(([, , , options]) => options)).toEqual([
      {},
      { addDevice: true },
      { challengeHex: "aa" },
      { twoFactor },
      { addDevice: true, twoFactor },
    ]);
  } finally {
    login.mockRestore();
    ready.mockRestore();
  }
});
