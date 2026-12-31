import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  authChallengeSigningBytes,
  sign,
  toFingerprint,
  twoFactorEnableSigningBytes,
  twoFactorSetupSigningBytes,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import invariant from "invariant";
import { requestChallenge, submitVerify } from "../../../test/helpers/api";
import {
  authenticatorCode,
  signedTwoFactorEnableSignature,
  signedTwoFactorSetupBody,
  twoFactorRequest,
} from "../../../test/helpers/auth/twoFactor";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { createRouteApp } from "../../routeApp";
import { loadTwoFactorRecord } from "../../workflows/auth/twoFactor/store";

type RouteApp = ReturnType<typeof createRouteApp>;

async function signInWithDeviceKey(user: TestUser): Promise<string> {
  const deviceFingerprint = await toFingerprint(
    user.device.signingKeyPair.signingPublicKey,
  );
  const challengeResponse = await requestChallenge(deviceFingerprint);
  expect(challengeResponse.status).toBe(200);
  const { challenge } = await challengeResponse.json();
  const verify = await submitVerify(
    deviceFingerprint,
    sign(
      authChallengeSigningBytes({
        apiOrigin: "http://localhost",
        challengeHex: challenge,
        fingerprint: deviceFingerprint,
      }),
      user.device.signingKeyPair.signingPrivateKey,
    ),
  );
  expect(verify.status).toBe(200);
  const body = (await verify.json()) as { token?: string };
  invariant(typeof body.token === "string", "expected device session token");
  return body.token;
}

async function expectRootKeyRequired(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.rootKeyRequired,
  });
}

async function issueOriginChallenge(
  app: RouteApp,
  fingerprint: string,
): Promise<string> {
  const res = await app.request("/auth/challenge", {
    body: JSON.stringify({ fingerprint }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { challenge: string };
  return body.challenge;
}

function postOriginTwoFactor(
  app: RouteApp,
  token: string,
  path: "/setup" | "/enable",
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    app.request(`/auth/two-factor${path}`, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
}

test("an active device key and login-domain signatures cannot start two-factor setup", async () => {
  const user = createTestUser();
  await registerAndAuthenticate(user);
  const deviceToken = await signInWithDeviceKey(user);

  // Signing the root fingerprint's challenge with the enrolled device key fails.
  await expectRootKeyRequired(
    await twoFactorRequest(
      deviceToken,
      "/setup",
      await signedTwoFactorSetupBody(user, {
        signingPrivateKey: user.device.signingKeyPair.signingPrivateKey,
      }),
    ),
  );
  expect(await loadTwoFactorRecord(db, user.userId)).toBeUndefined();

  // Signing with the login domain (instead of two-factor-setup) fails.
  const { challenge } = await (await requestChallenge(user.fingerprint)).json();
  const loginDomainSig = bytesToBase64(
    sign(
      authChallengeSigningBytes({
        apiOrigin: "http://localhost",
        challengeHex: challenge,
        fingerprint: user.fingerprint,
      }),
      user.signing.signingPrivateKey,
    ),
  );
  await expectRootKeyRequired(
    await twoFactorRequest(deviceToken, "/setup", {
      rootSignature: loginDomainSig,
    }),
  );

  // A device-key session that also holds the root key succeeds, and replaying
  // the consumed setup body fails.
  const validSetupBody = await signedTwoFactorSetupBody(user);
  expect(
    (await twoFactorRequest(deviceToken, "/setup", validSetupBody)).status,
  ).toBe(200);
  await expectRootKeyRequired(
    await twoFactorRequest(deviceToken, "/setup", validSetupBody),
  );
});

test("device-signed and stale enable proofs fail without advancing lockout", async () => {
  const user = createTestUser();
  await registerAndAuthenticate(user);
  const deviceToken = await signInWithDeviceKey(user);

  const started = await twoFactorRequest(
    deviceToken,
    "/setup",
    await signedTwoFactorSetupBody(user),
  );
  expect(started.status).toBe(200);
  const { secret, setupChallenge } = (await started.json()) as {
    secret: string;
    setupChallenge: string;
  };

  // Repeated device-signed enable attempts fail with 403 and leave failedAttempts untouched.
  const deviceEnableSig = signedTwoFactorEnableSignature(user, setupChallenge, {
    signingPrivateKey: user.device.signingKeyPair.signingPrivateKey,
  });
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await expectRootKeyRequired(
      await twoFactorRequest(deviceToken, "/enable", {
        code: authenticatorCode(secret),
        rememberDevice: true,
        rootSignature: deviceEnableSig,
        setupChallenge,
      }),
    );
  }
  const pending = await loadTwoFactorRecord(db, user.userId);
  expect(pending?.enabledAt).toBeNull();
  expect(pending?.failedAttempts).toBe(0);
  expect(pending?.lockedUntil).toBeNull();

  // Replacing the pending secret invalidates root proofs over the older
  // setupChallenge with 409 setup_missing (distinct from 403 non-root).
  const secondSetup = await twoFactorRequest(
    deviceToken,
    "/setup",
    await signedTwoFactorSetupBody(user),
  );
  expect(secondSetup.status).toBe(200);
  const { secret: secondSecret, setupChallenge: secondChallenge } =
    (await secondSetup.json()) as {
      secret: string;
      setupChallenge: string;
    };
  expect(secondChallenge).not.toBe(setupChallenge);
  const staleProof = await twoFactorRequest(deviceToken, "/enable", {
    code: authenticatorCode(secondSecret),
    rememberDevice: false,
    rootSignature: signedTwoFactorEnableSignature(user, setupChallenge),
    setupChallenge,
  });
  expect(staleProof.status).toBe(409);
  expect(await staleProof.json()).toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.setupMissing,
  });

  // Replaying an older root signature against the newer setupChallenge fails
  // signature verification with 403 rootKeyRequired.
  await expectRootKeyRequired(
    await twoFactorRequest(deviceToken, "/enable", {
      code: authenticatorCode(secondSecret),
      rememberDevice: false,
      rootSignature: signedTwoFactorEnableSignature(user, setupChallenge),
      setupChallenge: secondChallenge,
    }),
  );

  // The root signature bound to the current setupChallenge completes enrollment.
  const completed = await twoFactorRequest(deviceToken, "/enable", {
    code: authenticatorCode(secondSecret),
    rememberDevice: false,
    rootSignature: signedTwoFactorEnableSignature(user, secondChallenge),
    setupChallenge: secondChallenge,
  });
  expect(completed.status).toBe(200);
});

test("two-factor root-key proofs are bound to the configured publicOrigin", async () => {
  const publicOrigin = "https://api.example.test";
  const app = createRouteApp({}, { publicOrigin });
  const user = createTestUser();
  await registerAndAuthenticate(user);

  const signSetup = async (apiOrigin: string) => ({
    rootSignature: bytesToBase64(
      sign(
        twoFactorSetupSigningBytes({
          apiOrigin,
          challengeHex: await issueOriginChallenge(app, user.fingerprint),
          fingerprint: user.fingerprint,
        }),
        user.signing.signingPrivateKey,
      ),
    ),
  });
  const signEnable = (apiOrigin: string, setupChallenge: string) =>
    bytesToBase64(
      sign(
        twoFactorEnableSigningBytes({
          apiOrigin,
          fingerprint: user.fingerprint,
          setupChallenge,
        }),
        user.signing.signingPrivateKey,
      ),
    );

  await expectRootKeyRequired(
    await postOriginTwoFactor(
      app,
      user.token,
      "/setup",
      await signSetup("http://localhost"),
    ),
  );
  const rightOriginSetup = await postOriginTwoFactor(
    app,
    user.token,
    "/setup",
    await signSetup(publicOrigin),
  );
  expect(rightOriginSetup.status).toBe(200);
  const { secret, setupChallenge } = (await rightOriginSetup.json()) as {
    secret: string;
    setupChallenge: string;
  };

  await expectRootKeyRequired(
    await postOriginTwoFactor(app, user.token, "/enable", {
      code: authenticatorCode(secret),
      rememberDevice: false,
      rootSignature: signEnable("http://localhost", setupChallenge),
      setupChallenge,
    }),
  );
  const rightOriginEnable = await postOriginTwoFactor(
    app,
    user.token,
    "/enable",
    {
      code: authenticatorCode(secret),
      rememberDevice: false,
      rootSignature: signEnable(publicOrigin, setupChallenge),
      setupChallenge,
    },
  );
  expect(rightOriginEnable.status).toBe(200);
});
