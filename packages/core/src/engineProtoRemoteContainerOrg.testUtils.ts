import { expect } from "bun:test";
import type {
  EngineRemoteJournalSubmissionInput,
  EngineRemotePrincipalHeadRefInput,
  EngineRemotePrincipalMemberEnvelopeInput,
  EngineRemotePrincipalSignerInput,
} from "./engineRemoteOrgWorkflowTypes";
import type { EngineRemoteContainerMutationBaseInput } from "./engineRemoteWorkflowTypes";
import { encodeBase64 } from "./engineWasmCodec";
import { createPqcClient } from "./index";
import {
  createNativeCoreTransport,
  type NativeEngineHost,
  openNativeMemoryEngine,
} from "./native";

export const API_ORIGIN = "https://api.example.test";
export const [
  ORG_ID,
  USER_ID,
  DEVICE_ID,
  GROUP_ID,
  CONTAINER_ID,
  CLAIM,
  HEX64_A,
  HEX64_B,
] = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
  "55555555-5555-4555-8555-555555555555",
  "container-org-proto-claim-token-0123",
  "a".repeat(64),
  "b".repeat(64),
] as const;

const pqc = createPqcClient(createNativeCoreTransport());
export const DSA_KEYS = pqc.mlDsa87Keygen({
  seed: new Uint8Array(32).fill(5),
});
const kem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(6) });
export const SIG_PUB_B64 = encodeBase64(DSA_KEYS.publicKey);
export const SIG_SEC_B64 = encodeBase64(DSA_KEYS.secretKey);
export const KEM_PUB_B64 = encodeBase64(kem.publicKey);
export const KEK_B64 = encodeBase64(new Uint8Array(32).fill(0x77));

export const BASE_CREDS: EngineRemoteContainerMutationBaseInput = {
  author: {
    organizationId: ORG_ID,
    signerDeviceId: DEVICE_ID,
    signerPublicKeyBase64: SIG_PUB_B64,
    signerSecretKeyBase64: SIG_SEC_B64,
    signerUserId: USER_ID,
  },
  knownKeks: { "ep-1": KEK_B64 },
};

export const JOURNAL: EngineRemoteJournalSubmissionInput = {
  groupId: GROUP_ID,
  readModelCursor: "cur-1",
  scope: {
    identityTrustDomain: API_ORIGIN,
    organizationId: ORG_ID,
    signingFingerprint: HEX64_A,
    userId: USER_ID,
  },
  signingPublicKeyBase64: SIG_PUB_B64,
  signingSecretKeyBase64: SIG_SEC_B64,
};

export const SIGNER: EngineRemotePrincipalSignerInput = {
  deviceId: DEVICE_ID,
  signingPublicKeyBase64: SIG_PUB_B64,
  signingSecretKeyBase64: SIG_SEC_B64,
  userId: USER_ID,
};

export const HEAD: EngineRemotePrincipalHeadRefInput = {
  keyEpoch: 1,
  keyFingerprint: HEX64_B,
  principalId: GROUP_ID,
  principalType: "group",
  stateHash: HEX64_A,
  version: 2,
};

export const ENVELOPE: EngineRemotePrincipalMemberEnvelopeInput = {
  kemCipherText: "ct",
  memberKeyFingerprint: HEX64_B,
  userDeviceStateHash: HEX64_A,
  userId: USER_ID,
  userKeyEpoch: 1,
  wrappedKey: "wk",
};

export type ExpectedRemoteOutcome =
  | {
      readonly bodyMatch?: Record<string, unknown>;
      readonly kind: "http";
      readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      readonly path: string;
    }
  | {
      readonly errorIncludes?: string;
      readonly kind: "local";
      readonly ok: boolean;
    };

export function openAuthedRemoteHost(): NativeEngineHost {
  const nowMs = Date.now();
  const host = openNativeMemoryEngine();
  host.migrateSchema();
  host.syncInit({
    apiOrigin: API_ORIGIN,
    deviceId: DEVICE_ID,
    userId: USER_ID,
  });
  host.syncSetSession({
    issuedAtMs: nowMs,
    loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-cm-org" },
    token: "tok-cm-org",
    userId: USER_ID,
  });
  host.syncInstallCredentials({
    author: BASE_CREDS.author,
    runtimePeerSeed: "peer-seed-cm-org",
  });
  return host;
}

export function assertRemoteRoundTrips<
  T extends { readonly operation: string },
>(
  host: NativeEngineHost,
  kind: "remoteContainerMutation" | "remoteOrgWorkflow",
  cases: ReadonlyArray<readonly [T, ExpectedRemoteOutcome]>,
  invoke: (input: T) => ReturnType<NativeEngineHost["remoteContainerMutation"]>,
): void {
  for (const [input, expected] of cases) {
    const status = invoke(input);
    const eff = status.effects.find((e) => e.type === "sendHttp");
    if (expected.kind === "http") {
      expect(eff?.type).toBe("sendHttp");
      if (eff?.type !== "sendHttp") continue;
      expect(eff.method).toBe(expected.method);
      expect(eff.url).toBe(`${API_ORIGIN}${expected.path}`);
      if (expected.bodyMatch !== undefined) {
        expect(eff.body).not.toBeNull();
        const parsed = JSON.parse(
          new TextDecoder().decode(eff.body ?? new Uint8Array()),
        );
        expect(parsed).toMatchObject(expected.bodyMatch);
      }
      host.syncDeliverHttpError(eff.requestId, `${kind}_rt_abort`, false);
    } else {
      expect(eff).toBeUndefined();
      const res = status.lastWorkflowResult;
      expect(res).toMatchObject({
        kind,
        ok: expected.ok,
        operation: input.operation,
      });
      if (expected.errorIncludes !== undefined) {
        expect(res && "error" in res ? res.error : undefined).toContain(
          expected.errorIncludes,
        );
      }
    }
  }
}
