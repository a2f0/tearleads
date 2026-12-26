import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { currentTotpCode } from "@tearleads/bob-and-alice/harness/totp";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { TwoFactorRequestError } from "@tearleads/client-sdk";
import {
  generateSigningKeyPair,
  ML_DSA87_SIGNATURE_BYTES,
  sign,
  twoFactorSetupSigningBytes,
} from "@tearleads/crypto";
import {
  currentDeviceId,
  pairSeedlessDevice,
} from "../harness/deviceLifecycle";
import { refusalCodes, sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function attemptRawTwoFactorHostage(input: {
  readonly apiOrigin: string;
  readonly attackerToken: string;
  readonly rootFingerprint: string;
  readonly pendingTotpCode: string;
}): Promise<void> {
  const challengeRes = await fetch(`${input.apiOrigin}/auth/challenge`, {
    body: JSON.stringify({ fingerprint: input.rootFingerprint }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  expect(challengeRes.status).toBe(200);
  const { challenge } = (await challengeRes.json()) as { challenge: string };

  // A forged signature from a non-root signing key cannot start setup.
  const attackerKeys = generateSigningKeyPair(new Uint8Array(32).fill(9));
  const forgedSetupSignature = Buffer.from(
    sign(
      twoFactorSetupSigningBytes({
        apiOrigin: input.apiOrigin,
        challengeHex: challenge,
        fingerprint: input.rootFingerprint,
      }),
      attackerKeys.signingPrivateKey,
    ),
  ).toString("base64");
  const rawSetup = await fetch(`${input.apiOrigin}/auth/two-factor/setup`, {
    body: JSON.stringify({ rootSignature: forgedSetupSignature }),
    headers: {
      Authorization: `Bearer ${input.attackerToken}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(rawSetup.status).toBe(403);
  expect(await rawSetup.json()).toMatchObject({
    code: "two_factor_root_key_required",
  });

  // Even when a pending setup already exists on the account, a forged enable
  // request is refused with 403 and does not advance the lockout counter.
  const bogusEnableSignature = Buffer.from(
    new Uint8Array(ML_DSA87_SIGNATURE_BYTES),
  ).toString("base64");
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const rawEnable = await fetch(`${input.apiOrigin}/auth/two-factor/enable`, {
      body: JSON.stringify({
        code: input.pendingTotpCode,
        rememberDevice: true,
        rootSignature: bogusEnableSignature,
        setupChallenge: "0".repeat(64),
      }),
      headers: {
        Authorization: `Bearer ${input.attackerToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    });
    expect(rawEnable.status).toBe(403);
    expect(await rawEnable.json()).toMatchObject({
      code: "two_factor_root_key_required",
    });
  }
}

// Turning two-factor on requires cryptographic proof of possession of the
// user's root signing key on both setup and enable. A compromised seedless
// paired device cannot enroll attacker-controlled two-factor (neither through
// the SDK nor through raw API calls), cannot lock out an in-flight setup, and
// cannot block cold recovery with the 24-word recovery phrase.
test("a compromised seedless device cannot turn on two-factor or lock out the recovery phrase", async () => {
  world = await World.create();
  const { alice, document } = await sharedFolder(world, {
    persistentAlice: true,
  });
  const ref = world.documentRef(document);
  const laptop = await world.restartDevice(alice);
  const { device: stolenTablet, deviceId: stolenTabletId } =
    await pairSeedlessDevice(world, alice, laptop, "alice-tablet");
  // Confirm the paired tablet truly holds neither seed phrase nor root keys,
  // and currently has live synced access to Alice's document.
  expect(stolenTablet.sdk.identity.seedPhrase).toBeNull();
  expect(stolenTablet.sdk.identity.signingKeyPair).toBeNull();
  expect(stolenTablet.sdk.identity.encapsulationKeyPair).toBeNull();
  expect(await readText(stolenTablet, ref)).toBe("seed\n");

  // SDK refuses setup immediately on a seedless install.
  const sdkRefusal = await stolenTablet.sdk.twoFactor
    .beginSetup()
    .catch((error: unknown) => error);
  expect(sdkRefusal).toBeInstanceOf(TwoFactorRequestError);
  expect(sdkRefusal).toMatchObject({
    code: "two_factor_root_key_required",
    status: 403,
  });

  // Even if Alice has an unconfirmed setup in flight on her honest laptop,
  // raw HTTP calls from the stolen tablet fail with 403 without locking out.
  const alicePendingSetup = await laptop.sdk.twoFactor.beginSetup();
  const attackerToken = stolenTablet.sdk.session.authToken;
  const rootFingerprint = laptop.sdk.identity.signingFingerprint;
  if (!attackerToken || !rootFingerprint) {
    throw new Error("Expected stolen tablet auth token and root fingerprint");
  }
  await attemptRawTwoFactorHostage({
    apiOrigin: stolenTablet.apiOrigin,
    attackerToken,
    pendingTotpCode: currentTotpCode(alicePendingSetup.secret),
    rootFingerprint,
  });

  // Alice's honest laptop remains signed in and two-factor stays off.
  expect((await laptop.sdk.twoFactor.status()).enabled).toBe(false);
  expect(laptop.sdk.session.isAuthenticated).toBe(true);

  // Alice recovers cleanly on a blank install with her root keys (no second
  // factor blocking her) and evicts the stolen tablet.
  const recoveryInstall = await world.openBlankDevice("alice-recovery");
  await recoveryInstall.sdk.identity.setKeyPairs(alice.keys);
  expect(await recoveryInstall.sdk.session.login()).toBe(true);
  world.attachDevice(alice, recoveryInstall);
  expect(
    await recoveryInstall.sdk.devices.remove(stolenTabletId),
  ).toMatchObject({ status: "removed", thisInstall: false });
  await world.editDocument(
    alice,
    document,
    "seed\nafter evicting stolen tablet\n",
    recoveryInstall,
  );
  expect(await readText(recoveryInstall, ref)).toBe(
    "seed\nafter evicting stolen tablet\n",
  );
  expect(await readText(stolenTablet, ref)).toBe("seed\n");
  expectNoSecurityIncidents(world);
}, 120_000);

// When two-factor is already enabled under Alice's own authenticator, a
// compromised seedless tablet cannot disable it or rotate recovery codes
// without a code, and even if the tablet races to remove Alice's honest
// devices from her device chain, cold recovery with her root keys and second
// factor evicts the stolen tablet and rotates the user encryption key epoch.
test("root recovery evicts a compromised seedless device that removed honest devices when two-factor is already protected", async () => {
  world = await World.create();
  const { alice, document } = await sharedFolder(world, {
    persistentAlice: true,
  });
  const ref = world.documentRef(document);
  const laptop = await world.restartDevice(alice);
  const laptopDeviceId = await currentDeviceId(laptop);
  if (!laptopDeviceId) throw laptop.failure("expected enrolled laptop id");

  // Alice pairs a seedless tablet, turns on her own authenticator from her
  // seed-backed laptop (signed in with its device key), and signs the tablet
  // back in with a remembered second factor.
  const { device: stolenTablet, deviceId: stolenTabletId } =
    await pairSeedlessDevice(world, alice, laptop, "alice-stolen-tablet", {
      persistent: true,
    });
  const aliceSetup = await laptop.sdk.twoFactor.beginSetup();
  const [tabletLoginCode, aliceRecoveryCode] =
    await laptop.sdk.twoFactor.enable(currentTotpCode(aliceSetup.secret), {
      rememberDevice: true,
    });
  if (!tabletLoginCode || !aliceRecoveryCode) {
    throw new Error("Expected Alice recovery codes");
  }
  expect(
    await stolenTablet.sdk.session.login(undefined, {
      code: tabletLoginCode,
      method: "recovery_code",
      rememberDevice: true,
    }),
  ).toBe(true);
  expect(await readText(stolenTablet, ref)).toBe("seed\n");

  // Compromised tablet tries to disable 2FA or steal recovery codes with a
  // bogus code and is refused.
  await expect(
    stolenTablet.sdk.twoFactor.disable({ code: "000000", method: "totp" }),
  ).rejects.toThrow();
  await expect(
    stolenTablet.sdk.twoFactor.regenerateRecoveryCodes({
      code: "000000",
      method: "totp",
    }),
  ).rejects.toThrow();

  // Compromised tablet escalates by removing Alice's honest laptop from the
  // user device chain.
  expect(await stolenTablet.sdk.devices.remove(laptopDeviceId)).toMatchObject({
    status: "removed",
    thisInstall: false,
  });
  await until(
    async () =>
      !(await stolenTablet.sdk.devices.list()).some(
        (entry) => entry.deviceId === laptopDeviceId,
      ),
    "stolen tablet to remove Alice's laptop from the device chain",
  );

  // Alice performs cold recovery on a clean install using her root keys plus
  // her own recovery code, enrolls the clean install, and evicts the stolen
  // tablet.
  const recovered = await world.openBlankDevice("alice-recovered");
  await recovered.sdk.identity.setKeyPairs(alice.keys);
  expect(
    await recovered.sdk.session.login(undefined, {
      code: aliceRecoveryCode,
      method: "recovery_code",
      rememberDevice: true,
    }),
  ).toBe(true);
  world.attachDevice(alice, recovered);
  expect(await recovered.sdk.devices.remove(stolenTabletId)).toMatchObject({
    status: "removed",
    thisInstall: false,
  });

  // Stolen tablet's session is revoked (`session_refresh_required`), its
  // device key is rejected (`404 Unknown fingerprint`), it is signed out, it
  // cannot read post-eviction edits or push new writes, and it cannot sign in
  // again on restart.
  await world.editDocument(
    alice,
    document,
    "seed\npost-eviction secret\n",
    recovered,
  );
  expect(await readText(recovered, ref)).toBe("seed\npost-eviction secret\n");
  expect(await readText(stolenTablet, ref)).toBe("seed\n");
  await stolenTablet.idle();
  expect(refusalCodes(stolenTablet)).toContain("session_refresh_required");
  expect(
    stolenTablet.transport.history.some(
      ({ method, path, status }) =>
        method === "POST" && path === "/auth/challenge" && status === 404,
    ),
  ).toBe(true);
  expect(stolenTablet.sdk.session.isAuthenticated).toBe(false);
  expect(await readText(recovered, ref)).toBe("seed\npost-eviction secret\n");
  await expect(world.restartDevice(alice, stolenTablet)).rejects.toThrow(
    "could not log in after restart",
  );
  expectNoSecurityIncidents(world);
}, 120_000);
