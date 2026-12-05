import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  bytesToHex,
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  createIdentitySeedPhraseFromEntropy,
  createUserKeyEpochSecret,
  formatDevicePairingSasCode,
  generateIdentityKeyPairsFromSeedPhrase,
  generateKemKeyPair,
  generateUserDeviceKeys,
  KeyingVerificationError,
  ML_DSA87_PUBLIC_KEY_BYTES,
  signDevicePairingRequest,
  toFingerprint,
  type UserDeviceChainProgress,
  type UserDeviceStateBundle,
  type UserDeviceStateLink,
  userDeviceStateCheckpoint,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createMockRequestFailure,
  createTestExecSql,
} from "@tearleads/test-utils";
import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
} from "@tearleads/validators/util";
import { saveUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { type DeviceEnrollmentInput, Unavailable } from "./deviceEnrollment";
import {
  requiresRootForDeviceChainMutation,
  resolveChainMutationSigner,
} from "./deviceMutationSigner";
import {
  approveDevicePairing,
  type DevicePairingApproverInput,
} from "./devicePairing";
import { recoverUserDeviceWithSeedPhrase } from "./deviceRecovery";
import type { Session } from "./sessionTypes";

describe("device chain root-reserved headroom (#3619)", () => {
  test("resolveChainMutationSigner enforces soft caps cleanly for seedless devices and falls back to root when present", () => {
    const device = generateUserDeviceKeys();
    const rootSigningKeyPair = generateUserDeviceKeys().signingKeyPair;
    const activeOwnDevice = {
      checkpoint: {
        stateHash: "a".repeat(64),
        userId: "11111111-1111-4111-8111-111111111111",
        version: 1,
      },
      deviceId: device.deviceId,
      encapsulationKeyPair: device.encapsulationKeyPair,
      keyEpochSecrets: [createUserKeyEpochSecret()],
      signingKeyPair: device.signingKeyPair,
      status: "enrolled" as const,
    };
    const seedlessInput = {
      rootSigningKeyPair: null,
    } as unknown as DeviceEnrollmentInput;
    const rootInput = {
      rootSigningKeyPair,
    } as unknown as DeviceEnrollmentInput;

    // Below soft caps: active device signs directly.
    expect(
      resolveChainMutationSigner(seedlessInput, activeOwnDevice, {
        addedDeviceCount: 1,
        lifetimeDeviceCount: MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES - 1,
        nextKeyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
        nextVersion: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
      }),
    ).toMatchObject({ deviceId: device.deviceId, kind: "device" });

    // Lifetime device cap reached, but removing/renaming adds 0 devices: still device-signed.
    expect(
      resolveChainMutationSigner(seedlessInput, activeOwnDevice, {
        addedDeviceCount: 0,
        lifetimeDeviceCount: MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES + 5,
        nextKeyEpoch: 10,
        nextVersion: 20,
      }),
    ).toMatchObject({ deviceId: device.deviceId, kind: "device" });

    // Each soft cap breach requires root: seedless throws Unavailable (never KeyingVerificationError),
    // while an install holding root keys falls back to root.
    const headroomCases = [
      {
        addedDeviceCount: 0,
        lifetimeDeviceCount: 2,
        nextKeyEpoch: 2,
        nextVersion: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
      },
      {
        addedDeviceCount: 0,
        lifetimeDeviceCount: 2,
        nextKeyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
        nextVersion: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
      },
      {
        addedDeviceCount: 1,
        lifetimeDeviceCount: MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
        nextKeyEpoch: 2,
        nextVersion: 30,
      },
    ] as const;

    for (const planned of headroomCases) {
      expect(requiresRootForDeviceChainMutation(planned)).toBe(true);
      expect(() =>
        resolveChainMutationSigner(seedlessInput, activeOwnDevice, planned),
      ).toThrow(Unavailable);
      expect(() =>
        resolveChainMutationSigner(seedlessInput, activeOwnDevice, planned),
      ).not.toThrow(KeyingVerificationError);
      expect(
        resolveChainMutationSigner(rootInput, activeOwnDevice, planned),
      ).toEqual({
        kind: "root",
        signingPrivateKey: rootSigningKeyPair.signingPrivateKey,
      });
    }
  });

  test("seedless pairing returns unavailable at lifetime device soft cap while seed-phrase recovery succeeds in root headroom", async () => {
    const { close, execSql } = await createTestExecSql("device-headroom-e2e");
    try {
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x57),
      );
      const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      const rootFingerprint = await toFingerprint(
        derived.signingKeyPair.signingPublicKey,
      );
      const userId = "33333333-3333-4333-8333-333333333333";
      const trustDomain = "https://api.example.test";
      const identity = {
        rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
        rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
        userId,
      };

      // Build a real, cryptographically valid chain with exactly
      // MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES (896) devices across 29 links
      // (32 in genesis, then batches of 31 while keeping `keeper` active).
      // Disposable devices never sign, so they only need real ML-KEM-1024
      // encapsulation keys and distinct ML-DSA-87-sized public keys.
      let retiredCounter = 0;
      const createDisposableDevice = () => {
        retiredCounter += 1;
        const signingPublicKey = new Uint8Array(ML_DSA87_PUBLIC_KEY_BYTES);
        new DataView(signingPublicKey.buffer).setUint32(0, retiredCounter);
        const kemSeed = new Uint8Array(64);
        new DataView(kemSeed.buffer).setUint32(0, retiredCounter);
        return {
          deviceId: crypto.randomUUID(),
          descriptor: null,
          encapsulationPublicKey: generateKemKeyPair(kemSeed).publicKey,
          label: null,
          signingPublicKey,
        };
      };

      const keeper = generateUserDeviceKeys();
      const firstBatch = Array.from({ length: 31 }, createDisposableDevice);
      const secrets: Uint8Array[] = [createUserKeyEpochSecret()];
      const links: UserDeviceStateLink[] = [];
      let latestBundle: UserDeviceStateBundle;
      let progress: UserDeviceChainProgress;

      const genesis = await authorUserDeviceState({
        addDevices: [
          {
            deviceId: keeper.deviceId,
            encapsulationPublicKey: keeper.encapsulationKeyPair.publicKey,
            descriptor: null,
            label: null,
            signingPublicKey: keeper.signingKeyPair.signingPublicKey,
          },
          ...firstBatch,
        ],
        identity,
        keyEpochSecrets: secrets,
        progress: null,
        removeDeviceIds: [],
        signedAt: "2026-01-01T00:00:00.000Z",
        signer: {
          kind: "root",
          signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
        },
      });
      progress = genesis.progress;
      latestBundle = genesis.bundle;
      links.push(genesis.bundle.link);

      let activeDisposable = firstBatch;
      while (
        progress.devices.length < MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES
      ) {
        const remaining =
          MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES - progress.devices.length;
        const nextBatch = Array.from(
          { length: Math.min(31, remaining) },
          createDisposableDevice,
        );
        secrets.push(createUserKeyEpochSecret());
        const step = await authorUserDeviceState({
          addDevices: nextBatch,
          identity,
          keyEpochSecrets: secrets,
          progress,
          removeDeviceIds: activeDisposable.map((d) => d.deviceId),
          signedAt: "2026-01-01T00:00:01.000Z",
          signer: {
            deviceId: keeper.deviceId,
            kind: "device",
            signingPrivateKey: keeper.signingKeyPair.signingPrivateKey,
          },
        });
        progress = step.progress;
        latestBundle = step.bundle;
        links.push(step.bundle.link);
        activeDisposable = nextBatch;
      }
      expect(progress.devices).toHaveLength(
        MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
      );

      // Persist `keeper` as the locally enrolled seedless install.
      await saveUserDeviceEnrollment(
        execSql,
        { identityTrustDomain: trustDomain, userId },
        {
          checkpoint: userDeviceStateCheckpoint(progress),
          deviceId: keeper.deviceId,
          encapsulationKeyPair: keeper.encapsulationKeyPair,
          keyEpochSecrets: secrets,
          signingKeyPair: keeper.signingKeyPair,
          status: "enrolled",
        },
        () => undefined,
      );

      // Set up a valid pairing candidate for the seedless `approveDevicePairing` check.
      const candidateDevice = generateUserDeviceKeys();
      const pairingId = bytesToHex(new Uint8Array(16).fill(0x2a));
      const pairingNonceHex = createDevicePairingNonceHex();
      const signingPublicKey = bytesToBase64(
        candidateDevice.signingKeyPair.signingPublicKey,
      );
      const encapsulationPublicKey = bytesToBase64(
        candidateDevice.encapsulationKeyPair.publicKey,
      );
      const selfSignature = signDevicePairingRequest({
        deviceId: candidateDevice.deviceId,
        encapsulationPublicKey: candidateDevice.encapsulationKeyPair.publicKey,
        signingPrivateKey: candidateDevice.signingKeyPair.signingPrivateKey,
        signingPublicKey: candidateDevice.signingKeyPair.signingPublicKey,
      });
      const commitmentHex = computeDevicePairingCommitment({
        deviceId: candidateDevice.deviceId,
        encapsulationPublicKey,
        pairingId,
        signingPublicKey,
      });
      const expiresAt = new Date(Date.now() + 300_000).toISOString();

      let currentProgress = progress;
      let currentBundle = latestBundle;
      const chainApi: DevicePairingApproverInput["api"] = {
        commitUserDeviceStateResult: async (bundle) => {
          const verified = await verifyUserDeviceStateBundle({
            bundle,
            identity,
            progress: currentProgress,
          });
          if (!verified.ok) {
            return createMockRequestFailure({
              message: verified.error.message,
              status: verified.error.code === "unauthorized" ? 403 : 400,
            });
          }
          currentProgress = verified.value.progress;
          currentBundle = bundle;
          links.push(bundle.link);
          return {
            data: { head: userDeviceStateCheckpoint(currentProgress) },
            ok: true,
          };
        },
        completeDevicePairingResult: async () => ({
          data: { pairingId, status: "completed" as const },
          ok: true,
        }),
        getDevicePairingResult: async () => ({
          data: {
            deviceId: candidateDevice.deviceId,
            encapsulationPublicKey,
            expiresAt,
            pairingId,
            sealedDescriptor: null,
            selfSignature,
            signingPublicKey,
          },
          ok: true,
        }),
        getUserDeviceChainResult: async (_userId, afterVersion = 0) => ({
          data: {
            head: userDeviceStateCheckpoint(currentProgress),
            links: links.slice(afterVersion, afterVersion + 64),
          },
          ok: true,
        }),
        getUserDeviceKeysResult: async () => ({
          data: {
            head: userDeviceStateCheckpoint(currentProgress),
            keyEnvelopes: currentBundle.keyEnvelopes,
            sealedUserKeyring: currentBundle.sealedUserKeyring,
          },
          ok: true,
        }),
      };

      // 1. Seedless active device cannot pair device #897: cleanly returns
      // `unavailable` with guidance instead of throwing KeyingVerificationError.
      const pairingOutcome = await approveDevicePairing(
        {
          api: chainApi,
          execSql,
          identityTrustDomain: trustDomain,
          isCurrent: () => true,
          rootIdentity: {
            rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
            rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
          },
          rootRecoveryKeyPair: null,
          rootSigningKeyPair: null,
          userId,
        },
        {
          commitmentHex,
          deviceId: candidateDevice.deviceId,
          encapsulationPublicKey,
          expiresAt,
          pairingId,
          pairingNonceHex,
          reportedDescriptor: null,
          sasCode: formatDevicePairingSasCode(commitmentHex),
          signingPublicKey,
        },
      );
      expect(pairingOutcome).toEqual({
        reason:
          "device chain limit reached for device-signed updates; use your recovery phrase to manage devices",
        status: "unavailable",
      });

      // 2. Cold recovery with the recovery phrase revokes all active devices
      // and enrolls a replacement as device #897 inside root-reserved headroom.
      const incidents: unknown[] = [];
      let authToken: string | null = null;
      const recoveryApi = {
        ...chainApi,
        authenticate: async (fingerprint: string) => ({
          token: `token-${fingerprint.slice(0, 8)}`,
          userId,
        }),
        logout: async () => undefined,
        setAuthToken: (token: string | null) => {
          authToken = token;
        },
      } as unknown as ApiClient;

      const emptySnapshot = {
        encapsulationKeyPair: null,
        rootIdentity: null,
        seedPhrase: null,
        signingFingerprint: null,
        signingKeyPair: null,
      };
      const recovered = await recoverUserDeviceWithSeedPhrase(
        {
          api: recoveryApi,
          commitAuthenticatedSession: async () => undefined,
          database: { execSql, id: "db-headroom", status: "ready" },
          identity: {
            setDeviceBackedIdentity: async (rootIdentity) => ({
              ...emptySnapshot,
              rootIdentity,
              signingFingerprint: rootIdentity.signingFingerprint,
            }),
            snapshot: emptySnapshot,
          },
          identityTrustDomain: trustDomain,
          pinLocalUserIdentity: async () => undefined,
          reportSecurityIncident: async (incident) => {
            incidents.push(incident);
          },
          session: () =>
            ({
              authToken,
              captureSignIn: () => () => true,
              organizationId: null,
              snapshot: null,
              userId,
            }) as unknown as Session,
        },
        seedPhrase,
        { removeOtherDevices: true },
      );

      expect(incidents).toEqual([]);
      expect(recovered).toMatchObject({
        removedDeviceCount: 1 + activeDisposable.length,
        signingFingerprint: rootFingerprint,
        status: "recovered",
        userId,
      });
      expect(currentProgress.devices).toHaveLength(
        MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES + 1,
      );
      expect(
        currentProgress.devices.filter((d) => d.removedVersion === null),
      ).toHaveLength(1);
    } finally {
      close();
    }
  }, 15_000);
});
