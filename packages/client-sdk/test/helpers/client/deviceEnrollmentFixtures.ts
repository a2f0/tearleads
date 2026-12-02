import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  type UserDeviceChainProgress,
  type UserDeviceStateBundle,
  type UserRootIdentity,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import {
  createMockRequestFailure,
  createTestExecSql,
} from "@tearleads/test-utils";
import {
  type DeviceEnrollmentInput,
  enrollUserDevice,
} from "../../../src/client/session/deviceEnrollment";
import {
  type HeldUserDeviceEnrollment,
  loadUserDeviceEnrollment,
} from "../../../src/data/trustedUserIdentity";

export const identityTrustDomain = "https://api.example.test";

/** A server for one user's chain: it verifies and stores what it is sent. */
export class ChainServer {
  readonly bundles: UserDeviceStateBundle[] = [];
  progress: UserDeviceChainProgress | null = null;
  commits = 0;
  private committing: Promise<void> = Promise.resolve();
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
      // One commit at a time, as the API's per-user lock does.
      const previous = this.committing;
      const turn = Promise.withResolvers<void>();
      this.committing = turn.promise;
      await previous;
      try {
        const verified = await verifyUserDeviceStateBundle({
          identity: this.identity,
          progress: this.progress,
          bundle,
        });
        if (!verified.ok) {
          return failure(
            verified.error.code === "stale_predecessor" ? 409 : 400,
          );
        }
        this.progress = verified.value.progress;
        this.bundles.push(bundle);
        const head = this.head();
        if (!head) throw new Error("a committed chain has a head");
        return { ok: true, data: { head } };
      } finally {
        turn.resolve();
      }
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

export function failure(status: number) {
  return createMockRequestFailure({ message: `refused ${status}`, status });
}

export async function createUser() {
  const rootSigningKeyPair = generateSigningSeedAndKeyPair();
  const rootRecoveryKeyPair = generateKemSeedAndKeyPair();
  const userId = crypto.randomUUID();
  const identity: UserRootIdentity = {
    userId,
    rootSigningPublicKey: rootSigningKeyPair.signingPublicKey,
    rootRecoveryPublicKey: rootRecoveryKeyPair.publicKey,
  };
  const server = new ChainServer(identity);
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
      /** The stored enrollment of an install that still holds its keys. */
      held: async (): Promise<HeldUserDeviceEnrollment | null> => {
        const stored = await loadUserDeviceEnrollment(execSql, {
          identityTrustDomain,
          userId,
        });
        if (stored?.status === "removed") throw new Error("install removed");
        return stored;
      },
    };
  };
  return {
    identity,
    server,
    install,
    close: () => {
      for (const close of installs) close();
    },
  };
}
