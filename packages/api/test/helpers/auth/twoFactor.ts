import {
  authChallengeSigningBytes,
  sign,
  twoFactorEnableSigningBytes,
  twoFactorSetupSigningBytes,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { routeApp } from "../../../src/routeApp";
import { totpCode, totpStep } from "../../../src/workflows/auth/twoFactor/totp";
import { requestChallenge } from "../api";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** What an authenticator app does with the manual setup key. */
function decodeBase32(encoded: string): Uint8Array {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of encoded) {
    const value = BASE32_ALPHABET.indexOf(character);
    invariant(value >= 0, "expected a base32 character");
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

/** The authenticator code for a setup key, `offset` steps from now. */
export function authenticatorCode(secret: string, offset = 0): string {
  return totpCode(decodeBase32(secret), totpStep(Date.now()) + offset);
}

export function twoFactorRequest(
  token: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const authorization = { Authorization: `Bearer ${token}` };
  return Promise.resolve(
    routeApp.request(
      `/auth/two-factor${path}`,
      body === undefined
        ? { headers: authorization, method: path === "" ? "GET" : "POST" }
        : {
            body: JSON.stringify(body),
            headers: { ...authorization, "Content-Type": "application/json" },
            method: "POST",
          },
    ),
  );
}

/** Signs in with an optional second factor and returns the raw response. */
export async function verifyWithSecondFactor(
  user: TestUser,
  secondFactor: {
    readonly signer?: {
      readonly fingerprint: string;
      readonly signingPrivateKey: Uint8Array;
    };
    readonly twoFactor?: {
      readonly code: string;
      readonly method: "recovery_code" | "totp";
      readonly rememberDevice: boolean;
      readonly singleUseDeviceToken?: boolean | undefined;
    };
    readonly twoFactorDeviceToken?: string;
  } = {},
): Promise<Response> {
  const { signer, ...bodyFields } = secondFactor;
  const fingerprint = signer?.fingerprint ?? user.fingerprint;
  const signingPrivateKey =
    signer?.signingPrivateKey ?? user.signing.signingPrivateKey;
  const challengeResponse = await requestChallenge(fingerprint);
  const { challenge } = await challengeResponse.json();
  invariant(typeof challenge === "string", "expected challenge string");
  const signature = sign(
    authChallengeSigningBytes({
      apiOrigin: "http://localhost",
      challengeHex: challenge,
      fingerprint,
    }),
    signingPrivateKey,
  );
  return routeApp.request("/auth/verify", {
    body: JSON.stringify({
      fingerprint,
      signature: bytesToBase64(signature),
      ...bodyFields,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

export async function signedTwoFactorSetupBody(
  user: TestUser,
  options: {
    readonly apiOrigin?: string;
    readonly signingPrivateKey?: Uint8Array;
  } = {},
): Promise<{ readonly rootSignature: string }> {
  const challengeResponse = await requestChallenge(user.fingerprint);
  invariant(
    challengeResponse.status === 200,
    `challenge failed with ${challengeResponse.status}`,
  );
  const { challenge } = await challengeResponse.json();
  invariant(typeof challenge === "string", "expected challenge string");
  const signature = sign(
    twoFactorSetupSigningBytes({
      apiOrigin: options.apiOrigin ?? "http://localhost",
      challengeHex: challenge,
      fingerprint: user.fingerprint,
    }),
    options.signingPrivateKey ?? user.signing.signingPrivateKey,
  );
  return { rootSignature: bytesToBase64(signature) };
}

export function signedTwoFactorEnableSignature(
  user: TestUser,
  setupChallenge: string,
  options: {
    readonly apiOrigin?: string;
    readonly signingPrivateKey?: Uint8Array;
  } = {},
): string {
  return bytesToBase64(
    sign(
      twoFactorEnableSigningBytes({
        apiOrigin: options.apiOrigin ?? "http://localhost",
        fingerprint: user.fingerprint,
        setupChallenge,
      }),
      options.signingPrivateKey ?? user.signing.signingPrivateKey,
    ),
  );
}

/** Turns two-factor on for the session's identity; returns its setup key. */
export async function enableTwoFactorForTest(
  user: TestUser,
  rememberDevice = false,
  token = user.token,
): Promise<{
  readonly deviceToken?: string;
  /** The code that turned it on, whose step is now spent. */
  readonly enablingCode: string;
  readonly recoveryCodes: readonly string[];
  readonly secret: string;
}> {
  const setup = await twoFactorRequest(
    token,
    "/setup",
    await signedTwoFactorSetupBody(user),
  );
  invariant(setup.status === 200, `setup failed with ${setup.status}`);
  const { secret, setupChallenge } = await setup.json();
  invariant(typeof secret === "string", "expected setup key");
  invariant(typeof setupChallenge === "string", "expected setup challenge");
  const enablingCode = authenticatorCode(secret);
  const enable = await twoFactorRequest(token, "/enable", {
    code: enablingCode,
    rememberDevice,
    rootSignature: signedTwoFactorEnableSignature(user, setupChallenge),
    setupChallenge,
  });
  invariant(enable.status === 200, `enable failed with ${enable.status}`);
  const body = await enable.json();
  return { ...body, enablingCode, secret };
}
