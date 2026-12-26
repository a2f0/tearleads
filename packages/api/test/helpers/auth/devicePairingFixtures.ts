import { bytesToBase64 } from "@tearleads/encoding";
import type { TestUser } from "@tearleads/test-utils";
import { devicePairingWireHeaderNames } from "@tearleads/validators/operation";
import { routeApp } from "../../../src/routeApp";

export function requestPairingStatus(pairingId: string, statusToken?: string) {
  return routeApp.fetch(
    new Request(`http://localhost/auth/device-pairing/${pairingId}/status`, {
      ...(statusToken
        ? {
            headers: {
              [devicePairingWireHeaderNames.statusToken]: statusToken,
            },
          }
        : {}),
    }),
  );
}

export function getPairingSession(pairingId: string, token?: string) {
  return routeApp.fetch(
    new Request(`http://localhost/auth/device-pairing/${pairingId}`, {
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    }),
  );
}

export function deletePairingSession(pairingId: string, statusToken: string) {
  return routeApp.fetch(
    new Request(`http://localhost/auth/device-pairing/${pairingId}`, {
      method: "DELETE",
      headers: {
        [devicePairingWireHeaderNames.statusToken]: statusToken,
      },
    }),
  );
}

export function postCompletePairing(
  pairingId: string,
  token: string | null,
  body: unknown,
) {
  return routeApp.fetch(
    new Request(`http://localhost/auth/device-pairing/${pairingId}/complete`, {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

export function buildCompletePairingBody(input: {
  readonly approvalTag?: string | undefined;
  readonly headStateHash: string;
  readonly rootKeysFrom: TestUser;
  readonly userId?: string | undefined;
}) {
  return {
    approvalTag: input.approvalTag ?? "a".repeat(64),
    headStateHash: input.headStateHash,
    rootRecoveryPublicKey: bytesToBase64(input.rootKeysFrom.kem.publicKey),
    rootSigningPublicKey: bytesToBase64(
      input.rootKeysFrom.signing.signingPublicKey,
    ),
    userId: input.userId ?? input.rootKeysFrom.userId,
  };
}
