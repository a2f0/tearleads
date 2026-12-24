import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient } from "../../engine";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { collectEnginePolicySigners } from "./enginePolicyResolution";

afterEach(() => {
  mock.restore();
});

interface CapturedOrgOp {
  readonly operation?: unknown;
  readonly userId?: unknown;
}

test("collectEnginePolicySigners never imports directory users and only imports caller root when missing", async () => {
  const calls: CapturedOrgOp[] = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      calls.push(input as CapturedOrgOp);
      return {
        signingKeyFingerprint: "fp-alice",
        signingPublicKey: "pk-alice",
      };
    },
  );

  const client = {} as EngineClient;
  const withKey = await collectEnginePolicySigners({
    callerDeviceSigner: {
      fingerprint: "fp-alice-dev",
      publicKeyBase64: "pk-alice-dev",
      userId: "user-alice",
    },
    callerRootSigner: {
      signingKeyFingerprint: "fp-alice",
      signingPublicKeyBase64: "pk-alice",
      userId: "user-alice",
    },
    client,
  });
  expect(calls).toEqual([]);
  expect(withKey).toHaveLength(2);

  const withoutKey = await collectEnginePolicySigners({
    callerRootSigner: {
      signingKeyFingerprint: "fp-alice",
      signingPublicKeyBase64: null,
      userId: "user-alice",
    },
    client,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.operation).toBe("importVerifiedUser");
  expect(calls[0]?.userId).toBe("user-alice");
  expect(withoutKey).toEqual([
    {
      deviceId: "root",
      signingKeyFingerprint: "fp-alice",
      signingPublicKeyBase64: "pk-alice",
      userId: "user-alice",
    },
  ]);
});
