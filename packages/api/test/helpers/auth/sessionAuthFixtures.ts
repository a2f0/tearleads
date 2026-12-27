import { expect } from "bun:test";
import { authChallengeSigningBytes, sign } from "@tearleads/crypto";
import invariant from "invariant";
import type { RouteRequestBindings } from "../../../src/middleware/session";
import { requestChallenge, submitVerify } from "../api";
import { registerFreshKeys } from "./registrationFixtures";

export interface AuthKeyIdentity {
  readonly fingerprint: string;
  readonly signingPrivateKey: Uint8Array;
}

export async function requestChallengeString(
  fingerprint: string,
): Promise<string> {
  const challengeRes = await requestChallenge(fingerprint);
  expect(challengeRes.status).toBe(200);
  const { challenge } = await challengeRes.json();
  invariant(typeof challenge === "string", "expected challenge string");
  return challenge;
}

export function signAuthChallenge(input: {
  readonly apiOrigin?: string | undefined;
  readonly challenge: string;
  readonly fingerprint: string;
  readonly signingPrivateKey: Uint8Array;
}): Uint8Array {
  return sign(
    authChallengeSigningBytes({
      apiOrigin: input.apiOrigin ?? "http://localhost",
      challengeHex: input.challenge,
      fingerprint: input.fingerprint,
    }),
    input.signingPrivateKey,
  );
}

export async function requestAndVerifyChallenge(input: {
  readonly apiOrigin?: string | undefined;
  readonly bindings?: RouteRequestBindings | undefined;
  readonly fingerprint: string;
  readonly headers?: HeadersInit | undefined;
  readonly signingPrivateKey: Uint8Array;
}): Promise<Response> {
  const challenge = await requestChallengeString(input.fingerprint);
  const signature = signAuthChallenge({
    apiOrigin: input.apiOrigin,
    challenge,
    fingerprint: input.fingerprint,
    signingPrivateKey: input.signingPrivateKey,
  });
  return submitVerify(
    input.fingerprint,
    signature,
    input.headers,
    input.bindings,
  );
}

export async function authenticateKey(input: {
  readonly bindings?: RouteRequestBindings | undefined;
  readonly fingerprint: string;
  readonly headers?: HeadersInit | undefined;
  readonly signingPrivateKey: Uint8Array;
}): Promise<string> {
  const response = await requestAndVerifyChallenge(input);
  const body = await response.json();
  invariant(typeof body.token === "string", "expected token string");
  return body.token;
}

export async function registerAuthenticatedKey() {
  const registered = await registerFreshKeys();
  const token = await authenticateKey(registered);
  return { ...registered, token };
}
