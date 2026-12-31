import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { act, render, waitFor } from "@testing-library/react";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import { setAccountDeletionLocked } from "./accountDeletionLock";
import { useIdentity } from "./IdentityProvider";

afterEach(cleanupIdentityManagerTestEnvironment);

function CaptureIdentity({
  target,
}: {
  readonly target: { current: ReturnType<typeof useIdentity> | null };
}) {
  target.current = useIdentity();
  return null;
}

test("IdentityProvider enforces account deletion lock across actions while allowing explicit deletion-flow exemptions", async () => {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const tearleadsRef: { current: Tearleads | null } = { current: null };
  const identityRef: { current: ReturnType<typeof useIdentity> | null } = {
    current: null,
  };

  try {
    const hostConfig = createIdentityManagerHostConfig().withOverrides({
      localIdentityNamespace: "account-deletion-provider-lock-test",
    });
    render(
      <IdentityManagerTestRuntime
        hostConfig={hostConfig}
        onTearleadsReady={(sdk) => {
          tearleadsRef.current = sdk;
        }}
      >
        <CaptureIdentity target={identityRef} />
      </IdentityManagerTestRuntime>,
    );

    await waitFor(() => {
      expect(tearleadsRef.current).toBeTruthy();
      expect(identityRef.current).toBeTruthy();
    });
    const tearleads = tearleadsRef.current;
    if (!tearleads) throw new Error("Expected Tearleads SDK.");

    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    const fpA = tearleads.identity.signingFingerprint;
    if (!fpA) throw new Error("Expected first signing fingerprint.");
    await act(async () => {
      expect(await identityRef.current?.createIdentity()).toBe(true);
    });
    const fpB = tearleads.identity.signingFingerprint;
    if (!fpB) throw new Error("Expected second signing fingerprint.");

    act(() => {
      setAccountDeletionLocked(tearleads, true);
    });

    expect(await identityRef.current?.generateKey()).toBe(false);
    expect(await identityRef.current?.createIdentity()).toBe(false);
    expect(await identityRef.current?.switchIdentity(fpA)).toBe(false);
    expect(await identityRef.current?.destroyKey(fpB)).toBe(false);
    const seed = createIdentitySeedPhraseFromEntropy(
      new Uint8Array(32).fill(0x55),
    );
    await expect(identityRef.current?.restoreSeedPhrase(seed)).rejects.toThrow(
      "Finish account deletion cleanup",
    );
    expect(
      await identityRef.current?.recoverWithSeedPhrase(seed),
    ).toMatchObject({ status: "unavailable" });
    expect(
      await identityRef.current?.completeDevicePairing("pair-1", fpA),
    ).toMatchObject({ status: "unavailable" });
    expect(tearleads.identity.signingFingerprint).toBe(fpB);

    // Explicit deletion-flow exemptions still work while locked.
    const switched = identityRef.current?.switchIdentity(fpA, {
      allowDuringAccountDeletion: true,
    });
    expect(await switched).toBe(true);
    await waitFor(() => {
      expect(tearleads.identity.signingFingerprint).toBe(fpA);
    });

    const destroyed = identityRef.current?.destroyKey(fpA, {
      allowDuringAccountDeletion: true,
    });
    expect(await destroyed).toBe(true);
    expect(tearleads.identity.signingFingerprint).toBeNull();
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});
