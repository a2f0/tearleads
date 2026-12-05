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
import {
  createInstallDeviceHooks,
  createUserDevices,
  InstallDeviceKeyHolder,
} from "./installDevice";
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
      database: {
        execSql: sqlite.execSql,
        id: `install-device-${name}`,
        status: state.status,
      },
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
    expect(await device.key()).toEqual({ status: "not_enrolled" });

    // Keys the server may not have heard of yet do not sign in.
    const pending = enrollment("pending");
    await device.save(pending);
    expect(await device.key()).toEqual({ status: "not_enrolled" });

    const enrolled: HeldUserDeviceEnrollment = {
      ...pending,
      status: "enrolled",
      checkpoint: { userId, version: 1, stateHash: "b".repeat(64) },
    };
    await device.save(enrolled);
    expect(await device.key()).toEqual({
      key: {
        deviceName: `device:${enrolled.deviceId}:${"b".repeat(64)}`,
        fingerprint: await toFingerprint(
          enrolled.signingKeyPair.signingPublicKey,
        ),
        privateKey: enrolled.signingKeyPair.signingPrivateKey,
        publicKey: enrolled.signingKeyPair.signingPublicKey,
      },
      status: "enrolled",
    });

    await device.remove(enrolled.deviceId);
    expect(await device.key()).toEqual({ status: "removed" });
  } finally {
    device.close();
  }
});

test("no key without a bound user, a ready database, or a trust domain", async () => {
  const device = await install("prerequisites");
  try {
    await device.save(enrollment("enrolled"));
    expect((await device.key()).status).toBe("enrolled");

    device.state.boundUserId = null;
    expect(await device.key()).toEqual({ status: "not_enrolled" });
    device.state.boundUserId = userId;

    device.state.status = "idle";
    expect(await device.key()).toEqual({ status: "unavailable" });
    device.state.status = "ready";

    device.state.identityTrustDomain = null;
    expect(await device.key()).toEqual({ status: "unavailable" });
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
      authToken: "session-token",
      reported: 0,
      selfRemovals: [] as (string | null)[],
      signedIn: true,
      status: "ready" as "ready" | "idle",
    };
    const devices = createUserDevices({
      api: laptop.input.api as ApiClient,
      database: {
        execSql: laptop.input.execSql,
        id: "guards-laptop",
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
      reportSecurityIncident: async () => {
        state.reported += 1;
      },
      onSelfRemoved: (authToken) => {
        state.selfRemovals.push(authToken);
      },
      session: () =>
        ({
          authToken: state.authToken,
          captureSignIn: () => () => state.signedIn,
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
    expect(state.selfRemovals).toEqual([]);
    // The session is renewed under a new token while the removal runs.
    const removal = devices.remove(own?.deviceId ?? "");
    state.authToken = "renewed-token";
    await expect(removal).resolves.toEqual({
      status: "removed",
      thisInstall: true,
    });
    // Named by the sign-in that ran the removal, under the token it holds
    // now.
    expect(state.selfRemovals).toEqual(["renewed-token"]);

    // A chain that fails verification is recorded as a security incident:
    // here the server forgets the chain that recorded this removal.
    expect(state.reported).toBe(0);
    user.server.bundles.length = 0;
    user.server.progress = null;
    await expect(devices.list()).rejects.toThrow(
      "does not record this install's removal",
    );
    expect(state.reported).toBe(1);
  } finally {
    user.close();
  }
});

test("forgetting a session's device key leaves another session's alone", () => {
  const holder = new InstallDeviceKeyHolder();
  const key = {
    deviceName: `device:11111111-1111-4111-8111-111111111111:${"c".repeat(64)}`,
    fingerprint: "d".repeat(64),
    privateKey: new Uint8Array([1]),
  };
  const session = { authToken: "newer", rootFingerprint: "a".repeat(64) };
  holder.adopt(key, session);
  // A removal that ran in an earlier session reports its own token.
  holder.forgetSession("older");
  expect(holder.for(session)).toEqual(key);
  let heard = 0;
  const unsubscribe = holder.subscribe(() => {
    heard += 1;
  });
  holder.forgetSession("newer");
  expect(holder.for(session)).toBeNull();
  // Whatever cached the key is told once, and not for a key already gone.
  holder.forgetSession("newer");
  holder.keepOnlyFor({ authToken: null, rootFingerprint: null });
  expect(heard).toBe(1);
  holder.adopt(key, session);
  holder.keepOnlyFor({ ...session, rootFingerprint: "b".repeat(64) });
  expect(heard).toBe(2);
  unsubscribe();
  holder.adopt(key, session);
  holder.forgetSession("newer");
  expect(heard).toBe(2);
});

test("a sign-in replaced during a self-removal drops no key", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("superseded");
    await laptop.enroll();
    const state = { dropped: 0, reported: 0, signedIn: true };
    const devices = createUserDevices({
      api: laptop.input.api as ApiClient,
      database: {
        execSql: laptop.input.execSql,
        id: "superseded",
        status: "ready",
      },
      identity: {
        snapshot: {
          encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
          signingKeyPair: laptop.input.rootSigningKeyPair,
        } as Identity["snapshot"],
      },
      identityTrustDomain: laptop.input.identityTrustDomain,
      reportSecurityIncident: async () => {
        state.reported += 1;
      },
      onSelfRemoved: () => {
        state.dropped += 1;
      },
      session: () =>
        ({
          authToken: "token",
          captureSignIn: () => () => state.signedIn,
          isAuthenticated: true,
          userId: laptop.input.userId,
        }) as Session,
    });
    const [own] = await devices.list();
    // Another sign-in takes over once the removal is committed. The key it
    // holds is its own to decide.
    user.server.beforeNextCommit = async () => {
      queueMicrotask(() => {
        state.signedIn = false;
      });
    };
    await expect(devices.remove(own?.deviceId ?? "")).resolves.toMatchObject({
      status: "removed",
      thisInstall: true,
    });
    expect(state.dropped).toBe(0);
  } finally {
    user.close();
  }
});

test("an unenrolled install removing another device still triggers personal-org rotation tracking and reports personalOrgRotated: false", async () => {
  const user = await createUser();
  try {
    const enrolled = await user.install("unenrolled-remover-victim");
    const unenrolled = await user.install("unenrolled-remover-actor");
    await enrolled.enroll();
    const victimId = (await enrolled.held())?.deviceId ?? "";
    expect(victimId).not.toBe("");

    const rotationCalls: Array<{
      targetKeyEpoch: number;
      userId: string | null;
    }> = [];
    const devices = createUserDevices({
      api: user.server.api as unknown as ApiClient,
      database: {
        execSql: unenrolled.input.execSql,
        id: "db-unenrolled",
        status: "ready",
      },
      identity: {
        snapshot: {
          encapsulationKeyPair: unenrolled.input.rootRecoveryKeyPair,
          signingFingerprint: await toFingerprint(
            unenrolled.input.rootSigningKeyPair?.signingPublicKey ??
              new Uint8Array(),
          ),
          signingKeyPair: unenrolled.input.rootSigningKeyPair,
        } as Identity["snapshot"],
      },
      identityTrustDomain,
      reportSecurityIncident: async () => undefined,
      onSelfRemoved: () => undefined,
      onOtherDeviceRemoved: async ({ targetKeyEpoch, userId }) => {
        rotationCalls.push({ targetKeyEpoch, userId });
        return { rotated: false };
      },
      session: () =>
        ({
          authToken: "token",
          captureSignIn: () => () => true,
          isAuthenticated: true,
          userId: unenrolled.input.userId,
        }) as Session,
    });

    await expect(devices.remove(victimId)).resolves.toEqual({
      personalOrgRotated: false,
      status: "removed",
      thisInstall: false,
    });
    expect(rotationCalls).toEqual([
      { targetKeyEpoch: 2, userId: unenrolled.input.userId },
    ]);
  } finally {
    user.close();
  }
});

test("enrollDevice stops when database status leaves ready without replacing execSql", async () => {
  for (const failedStatus of ["error", "terminated"] as const) {
    const user = await createUser();
    try {
      const laptop = await user.install(`status-${failedStatus}`);
      const rootSigningKeyPair = laptop.input.rootSigningKeyPair;
      const rootRecoveryKeyPair = laptop.input.rootRecoveryKeyPair;
      if (!rootSigningKeyPair || !rootRecoveryKeyPair) {
        throw new Error("missing root keys");
      }
      const dbState = {
        status: "ready" as "idle" | "ready" | "error" | "terminated",
      };
      let deferredCalls = 0;
      let keyUpdates = 0;
      const session = {} as Session;
      const hooks = createInstallDeviceHooks({
        api: {
          ...user.server.api,
          getUserDeviceChainResult: async (
            chainUserId: string,
            afterVersion?: number,
            options?: {
              readonly reportErrors?: boolean;
              readonly signal?: AbortSignal;
            },
          ) => {
            const page = await user.server.api.getUserDeviceChainResult(
              chainUserId,
              afterVersion,
              options,
            );
            // Move database status out of `ready` while keeping the exact same
            // `execSql` reference.
            dbState.status = failedStatus;
            return page;
          },
        } as unknown as ApiClient,
        boundUserId: async () => laptop.input.userId,
        database: {
          execSql: laptop.input.execSql,
          id: `status-${failedStatus}`,
          get status() {
            return dbState.status;
          },
        },
        identityTrustDomain,
        log: () => undefined,
        onEnrollmentDeferred: () => {
          deferredCalls += 1;
        },
        onUserEncryptionKeysChanged: () => {
          keyUpdates += 1;
        },
        session: () => session,
      });

      await hooks.enrollDevice({
        isCurrent: () => true,
        rootIdentity: {
          rootRecoveryPublicKey: rootRecoveryKeyPair.publicKey,
          rootSigningPublicKey: rootSigningKeyPair.signingPublicKey,
        },
        rootRecoveryKeyPair,
        rootSigningKeyPair,
        userId: laptop.input.userId,
      });

      expect(user.server.commits).toBe(0);
      expect(await laptop.stored()).toBeNull();
      expect(deferredCalls).toBe(0);
      expect(keyUpdates).toBe(0);
    } finally {
      user.close();
    }
  }
});
