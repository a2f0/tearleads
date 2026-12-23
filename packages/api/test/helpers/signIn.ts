import {
  authChallengeSigningBytes,
  sign,
  toFingerprint,
  type UserDeviceKeys,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import { routeApp } from "../../src/routeApp";
import { requestChallenge, submitVerify } from "./api";

/** Answers `challenge` with `signingPrivateKey` as the key `fingerprint` names. */
export function answerChallenge(
  challenge: string,
  fingerprint: string,
  signingPrivateKey: Uint8Array,
): Promise<Response> {
  return submitVerify(
    fingerprint,
    sign(
      authChallengeSigningBytes({
        apiOrigin: "http://localhost",
        challengeHex: challenge,
        fingerprint,
      }),
      signingPrivateKey,
    ),
  );
}

/** Signs in with `signingPrivateKey`, claiming to be the key `fingerprint` names. */
export async function signIn(
  fingerprint: string,
  signingPrivateKey: Uint8Array,
): Promise<Response> {
  const challenged = await requestChallenge(fingerprint);
  if (challenged.status !== 200) return challenged;
  const { challenge } = await challenged.json();
  return answerChallenge(challenge, fingerprint, signingPrivateKey);
}

export async function deviceSignIn(device: UserDeviceKeys): Promise<Response> {
  const { signingPrivateKey, signingPublicKey } = device.signingKeyPair;
  return signIn(await toFingerprint(signingPublicKey), signingPrivateKey);
}

/** The token of a sign-in that must have worked. */
export async function tokenOf(
  answer: Response | Promise<Response>,
): Promise<string> {
  const response = await answer;
  if (response.status !== 200) {
    throw new Error(`sign-in failed with status ${response.status}`);
  }
  return (await response.json()).token;
}

/** The token of a new root session, which belongs to no device yet. */
export function rootSignIn(user: TestUser): Promise<string> {
  return tokenOf(signIn(user.fingerprint, user.signing.signingPrivateKey));
}

export async function listSessions(token: string) {
  const res = await routeApp.request("/auth/sessions", {
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    status: res.status,
    body: res.status === 200 ? await res.json() : null,
  };
}

/** The device that the session belongs to, or null, or the refusal's status. */
export async function sessionDevice(token: string) {
  const { body, status } = await listSessions(token);
  if (status !== 200) return status;
  return body.sessions.find(
    (session: { isCurrent: boolean }) => session.isCurrent,
  ).deviceId;
}
