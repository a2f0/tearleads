import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  type UserDeviceChainProgress,
  type UserDeviceStateBundle,
  type UserRootIdentity,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import {
  createMockRequestFailure,
  createTestExecSql,
} from "@tearleads/test-utils";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import {
  type DeviceEnrollmentInput,
  enrollUserDevice,
} from "./deviceEnrollment";

const identityTrustDomain = "https://api.example.test";

/** A server for one user's chain: it verifies and stores what it is sent. */
class ChainServer {
  readonly bundles: UserDeviceStateBundle[] = [];
  progress: UserDeviceChainProgress | null = null;
  commits = 0;
  offline = false;
  /** Runs once, just before the next commit is verified. */
  beforeNextCommit: (() => Promise<unknown>) | null = null;

  constructor(private readonly identity: UserRootIdentity) {}

  private head() {
    return this.progress
      ? {
          stateHash: this.progress.stateHashes.at(-1) ?? "",
          userId: this.identity.userId,
          version: this.progress.head.version,
        }
      : null;
  }

  readonly api: DeviceEnrollmentInput["api"] = {
    commitUserDeviceStateResult: async (bundle) => {
      if (this.offline) return failure(503);
      const hook = this.beforeNextCommit;
      this.beforeNextCommit = null;
      await hook?.();
      this.commits += 1;
      const verified = await verifyUserDeviceStateBundle({
        identity: this.identity,
        progress: this.progress,
        bundle,
      });
      if (!verified.ok) {
        return failure(verified.error.code === "stale_predecessor" ? 409 : 400);
      }
      this.progress = verified.value.progress;
      this.bundles.push(bundle);
      const head = this.head();
      if (!head) throw new Error("a committed chain has a head");
      return { ok: true, data: { head } };
    },
    getUserDeviceChainResult: async (_userId, afterVersion = 0) => {
      if (this.offline) return failure(503);
      return {
        ok: true,
        data: {
          head: this.head(),
          // Two per page, so a longer chain is read across pages.
          links: this.bundles
            .slice(afterVersion, afterVersion + 2)
            .map((bundle) => bundle.link),
        },
      };
    },
    getUserDeviceKeysResult: async () => {
      const last = this.bundles.at(-1);
      const head = this.head();
      if (this.offline) return failure(503);
      if (!last || !head) return failure(404);
      return {
        ok: true,
        data: {
          head,
          keyEnvelopes: last.keyEnvelopes,
          sealedUserKeyring: last.sealedUserKeyring,
        },
      };
    },
  };
}

function failure(status: number) {
  return createMockRequestFailure({ message: `refused ${status}`, status });
}

async function createUser() {
  const rootSigningKeyPair = generateSigningSeedAndKeyPair();
  const rootRecoveryKeyPair = generateKemSeedAndKeyPair();
  const userId = crypto.randomUUID();
  const server = new ChainServer({
    userId,
    rootSigningPublicKey: rootSigningKeyPair.signingPublicKey,
    rootRecoveryPublicKey: rootRecoveryKeyPair.publicKey,
  });
  const installs: (() => void)[] = [];
  const install = async (name: string) => {
    const { close, execSql } = await createTestExecSql(`devices-${name}`);
    installs.push(close);
    const input: DeviceEnrollmentInput = {
      api: server.api,
      execSql,
      identityTrustDomain,
      userId,
      rootSigningKeyPair,
      rootRecoveryKeyPair,
      isCurrent: () => true,
    };
    return {
      input,
      enroll: () => enrollUserDevice(input),
      stored: () =>
        loadUserDeviceEnrollment(execSql, { identityTrustDomain, userId }),
    };
  };
  return {
    server,
    install,
    close: () => {
      for (const close of installs) close();
    },
  };
}

test("the first install writes genesis and keeps its keys locally", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("genesis");
    const outcome = await laptop.enroll();
    const stored = await laptop.stored();

    expect(outcome).toEqual({
      status: "enrolled",
      deviceId: stored?.deviceId ?? "",
    });
    expect(user.server.progress?.head).toMatchObject({
      version: 1,
      signerKind: "root",
    });
    expect(user.server.progress?.head.devices.map((d) => d.deviceId)).toEqual([
      stored?.deviceId ?? "",
    ]);
    expect(stored?.keyEpochSecrets).toHaveLength(1);
    expect(stored?.checkpoint).toMatchObject({ version: 1 });
  } finally {
    user.close();
  }
});

test("signing in again verifies the chain and commits nothing", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("again");
    await laptop.enroll();
    const first = await laptop.stored();
    const outcome = await laptop.enroll();

    expect(outcome).toEqual({
      status: "enrolled",
      deviceId: first?.deviceId ?? "",
    });
    expect(user.server.commits).toBe(1);
    expect(await laptop.stored()).toEqual(first);
  } finally {
    user.close();
  }
});

test("a second install is added by the root and reads the key epoch", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("first");
    const phone = await user.install("second");
    await laptop.enroll();
    await phone.enroll();
    const [first, second] = [await laptop.stored(), await phone.stored()];

    expect(user.server.progress?.head).toMatchObject({
      version: 2,
      keyEpoch: 1,
    });
    expect(second?.deviceId).not.toBe(first?.deviceId);
    expect(second?.keyEpochSecrets).toEqual(first?.keyEpochSecrets ?? []);
    // The laptop's next sign-in advances its checkpoint past the pairing.
    await laptop.enroll();
    expect((await laptop.stored())?.checkpoint).toMatchObject({ version: 2 });
  } finally {
    user.close();
  }
});

test("two installs enrolling at once both end up in the chain", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("race-a");
    const phone = await user.install("race-b");
    // The phone's genesis lands while the laptop is about to commit its own.
    user.server.beforeNextCommit = () => phone.enroll();
    expect((await laptop.enroll()).status).toBe("enrolled");

    expect(user.server.progress?.head.devices).toHaveLength(2);
    expect(user.server.commits).toBe(3);
  } finally {
    user.close();
  }
});

test("an unreachable server defers enrollment without an error", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("offline");
    user.server.offline = true;
    expect(await laptop.enroll()).toMatchObject({ status: "unavailable" });
    expect(await laptop.stored()).toBeNull();
    user.server.offline = false;
    expect((await laptop.enroll()).status).toBe("enrolled");
  } finally {
    user.close();
  }
});

test("a sign-in that ended stores nothing", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("ended");
    let current = true;
    user.server.beforeNextCommit = async () => {
      current = false;
    };
    const outcome = await enrollUserDevice({
      ...laptop.input,
      isCurrent: () => current,
    });
    expect(outcome).toEqual({ status: "superseded" });
    expect(await laptop.stored()).toBeNull();
  } finally {
    user.close();
  }
});

test("a chain rolled back behind the checkpoint is refused", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("rollback-a");
    const phone = await user.install("rollback-b");
    await laptop.enroll();
    await phone.enroll();
    await laptop.enroll();
    // The server forgets the pairing the laptop has already verified.
    user.server.bundles.pop();
    user.server.progress = null;
    const rolledBack = await laptop.enroll().catch((error: unknown) => error);
    expect(rolledBack).toBeInstanceOf(KeyingVerificationError);
    expect(rolledBack).toHaveProperty("code", "rollback");
  } finally {
    user.close();
  }
});

test("a chain served under another root identity is refused", async () => {
  const user = await createUser();
  const other = await createUser();
  try {
    const laptop = await user.install("foreign-a");
    await (await other.install("foreign-b")).enroll();
    const refused = await enrollUserDevice({
      ...laptop.input,
      api: other.server.api,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(KeyingVerificationError);
    expect(await laptop.stored()).toBeNull();
  } finally {
    user.close();
    other.close();
  }
});
