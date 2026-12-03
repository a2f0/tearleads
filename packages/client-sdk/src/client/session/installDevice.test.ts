import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { createUser } from "../../../test/helpers/client/deviceEnrollmentFixtures";
import {
  type HeldUserDeviceEnrollment,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import { createInstallDeviceHooks, createUserDevices } from "./installDevice";
import type { Session } from "./sessionTypes";

const identityTrustDomain = "https://api.example.test";
const userId = "22222222-2222-4222-8222-222222222222";
const rootFingerprint = "a".repeat(64);

function enrollment(
  status: HeldUserDeviceEnrollment["status"],
): HeldUserDeviceEnrollment {
  const held = {
    deviceId: crypto.randomUUID(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    keyEpochSecrets: [crypto.getRandomValues(new Uint8Array(32))],
  };
  const checkpoint = { userId, version: 1, stateHash: "b".repeat(64) };
  return status === "enrolled"
    ? { ...held, status, checkpoint }
    : { ...held, status, checkpoint: null };
}

async function install(name: string) {
  const sqlite = await createTestExecSql(`install-device-${name}`);
  const state = {
    boundUserId: userId as string | null,
    status: "ready" as "ready" | "idle",
    identityTrustDomain: identityTrustDomain as string | null,
  };
  const hooks = () =>
    createInstallDeviceHooks({
      api: {} as ApiClient,
      boundUserId: async () => state.boundUserId,
      database: { execSql: sqlite.execSql, status: state.status },
      identityTrustDomain: state.identityTrustDomain,
      log: () => undefined,
      session: () => ({}) as Session,
    });
  return {
    close: sqlite.close,
    state,
    key: () => hooks().deviceSignInKey(rootFingerprint),
    save: (value: HeldUserDeviceEnrollment) =>
      saveUserDeviceEnrollment(
        sqlite.execSql,
        { identityTrustDomain, userId },
        value,
        () => {},
      ),
    remove: (deviceId: string) =>
      saveUserDeviceEnrollment(
        sqlite.execSql,
        { identityTrustDomain, userId },
        { status: "removed", deviceId },
        () => {},
      ),
  };
}

test("only a confirmed enrollment yields a device sign-in key", async () => {
  const device = await install("states");
  try {
    expect(await device.key()).toBeNull();

    // Keys the server may not have heard of yet do not sign in.
    const pending = enrollment("pending");
    await device.save(pending);
    expect(await device.key()).toBeNull();

    const enrolled: HeldUserDeviceEnrollment = {
      ...pending,
      status: "enrolled",
      checkpoint: { userId, version: 1, stateHash: "b".repeat(64) },
    };
    await device.save(enrolled);
    expect(await device.key()).toEqual({
      deviceName: `device:${enrolled.deviceId}:${"b".repeat(64)}`,
      fingerprint: await toFingerprint(
        enrolled.signingKeyPair.signingPublicKey,
      ),
      privateKey: enrolled.signingKeyPair.signingPrivateKey,
    });

    await device.remove(enrolled.deviceId);
    expect(await device.key()).toBeNull();
  } finally {
    device.close();
  }
});

test("no key without a bound user, a ready database, or a trust domain", async () => {
  const device = await install("prerequisites");
  try {
    await device.save(enrollment("enrolled"));
    expect(await device.key()).not.toBeNull();

    device.state.boundUserId = null;
    expect(await device.key()).toBeNull();
    device.state.boundUserId = userId;

    device.state.status = "idle";
    expect(await device.key()).toBeNull();
    device.state.status = "ready";

    device.state.identityTrustDomain = null;
    expect(await device.key()).toBeNull();
  } finally {
    device.close();
  }
});

test("managing devices needs a signed-in session with its identity", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("guards");
    await laptop.enroll();
    const snapshot = {
      encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
      signingKeyPair: laptop.input.rootSigningKeyPair,
    } as Identity["snapshot"];
    const state = {
      authenticated: true,
      identity: snapshot,
      selfRemovals: 0,
      status: "ready" as "ready" | "idle",
    };
    const devices = createUserDevices({
      api: laptop.input.api as ApiClient,
      database: {
        execSql: laptop.input.execSql,
        get status() {
          return state.status;
        },
      },
      identity: {
        get snapshot() {
          return state.identity;
        },
      },
      identityTrustDomain: laptop.input.identityTrustDomain,
      onSelfRemoved: () => {
        state.selfRemovals += 1;
      },
      session: () =>
        ({
          captureSignIn: () => () => true,
          isAuthenticated: state.authenticated,
          userId: laptop.input.userId,
        }) as Session,
    });
    const [own] = await devices.list();
    expect(own).toMatchObject({ isThisInstall: true });

    state.authenticated = false;
    await expect(devices.list()).rejects.toThrow(
      "Managing devices needs a signed-in session",
    );
    state.authenticated = true;
    state.status = "idle";
    await expect(devices.remove(own?.deviceId ?? "")).rejects.toThrow(
      "Managing devices needs a signed-in session",
    );
    state.status = "ready";
    state.identity = { ...snapshot, signingKeyPair: null };
    await expect(devices.list()).rejects.toThrow(
      "Managing devices needs a signed-in session",
    );
    state.identity = snapshot;

    // Removing another device is not a self-removal; removing its own is,
    // and tells the host so its device key signs no more.
    const phone = await user.install("guards-phone");
    await phone.enroll();
    const phoneId = (await phone.held())?.deviceId ?? "";
    await expect(devices.remove(phoneId)).resolves.toEqual({
      status: "removed",
      thisInstall: false,
    });
    expect(state.selfRemovals).toBe(0);
    await expect(devices.remove(own?.deviceId ?? "")).resolves.toEqual({
      status: "removed",
      thisInstall: true,
    });
    expect(state.selfRemovals).toBe(1);
  } finally {
    user.close();
  }
});
