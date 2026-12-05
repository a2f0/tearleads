import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { generateUserDeviceKeys } from "../../identity/userDeviceKeys";
import {
  computeDevicePairingApprovalTag,
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  formatDevicePairingSasCode,
  formatDevicePairingToken,
  parseDevicePairingToken,
  signDevicePairingRequest,
  verifyDevicePairingApprovalTag,
  verifyDevicePairingRequest,
} from "./devicePairing";
import { openUserDeviceLabel } from "./userDeviceLabel";
import { createUserRoot } from "./userDeviceState.testFixtures";
import { authorUserDeviceState } from "./userDeviceStateAuthoring";
import { createUserKeyEpochSecret } from "./userKeyEpoch";

describe("devicePairing", () => {
  test("self-signature verifies valid device keys and rejects tampering", () => {
    const device = generateUserDeviceKeys();
    const signingPublicKey = bytesToBase64(
      device.signingKeyPair.signingPublicKey,
    );
    const encapsulationPublicKey = bytesToBase64(
      device.encapsulationKeyPair.publicKey,
    );
    const selfSignature = signDevicePairingRequest({
      deviceId: device.deviceId,
      signingPrivateKey: device.signingKeyPair.signingPrivateKey,
      signingPublicKey: device.signingKeyPair.signingPublicKey,
      encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
    });

    expect(
      verifyDevicePairingRequest({
        deviceId: device.deviceId,
        signingPublicKey,
        encapsulationPublicKey,
        selfSignature,
      }),
    ).toBe(true);

    // Tampered deviceId fails
    expect(
      verifyDevicePairingRequest({
        deviceId: crypto.randomUUID(),
        signingPublicKey,
        encapsulationPublicKey,
        selfSignature,
      }),
    ).toBe(false);

    // Substituted encapsulation key fails
    const otherDevice = generateUserDeviceKeys();
    expect(
      verifyDevicePairingRequest({
        deviceId: device.deviceId,
        signingPublicKey,
        encapsulationPublicKey: bytesToBase64(
          otherDevice.encapsulationKeyPair.publicKey,
        ),
        selfSignature,
      }),
    ).toBe(false);

    // Malformed base64 fails
    expect(
      verifyDevicePairingRequest({
        deviceId: device.deviceId,
        signingPublicKey: "not-valid-key",
        encapsulationPublicKey,
        selfSignature,
      }),
    ).toBe(false);
  });

  test("token formatting, parsing, commitment, and SAS code round-trip", () => {
    const device = generateUserDeviceKeys();
    const pairingId = "0123456789abcdef0123456789abcdef";
    const pairingNonceHex = createDevicePairingNonceHex();
    const commitmentHex = computeDevicePairingCommitment({
      pairingId,
      deviceId: device.deviceId,
      signingPublicKey: bytesToBase64(device.signingKeyPair.signingPublicKey),
      encapsulationPublicKey: bytesToBase64(
        device.encapsulationKeyPair.publicKey,
      ),
    });

    const sas = formatDevicePairingSasCode(commitmentHex);
    expect(sas).toMatch(
      /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/,
    );

    const formatted = formatDevicePairingToken({
      version: 1,
      pairingId,
      pairingNonceHex,
      commitmentHex,
    });
    expect(
      parseDevicePairingToken(
        `  ${formatted.toUpperCase().replace("TEARLEADS-PAIR:V1:", "tearleads-pair:v1:")}  `,
      ),
    ).toEqual({
      version: 1,
      pairingId,
      pairingNonceHex,
      commitmentHex,
    });

    expect(parseDevicePairingToken("tearleads-pair:v2:abc")).toBeNull();
    expect(
      parseDevicePairingToken("tearleads-pair:v1:short:bad:hex"),
    ).toBeNull();
  });

  test("formatDevicePairingSasCode matches known-answer 5-bit extraction vectors across all byte boundaries", () => {
    // Alphabet: "23456789ABCDEFGHJKLMNPQRSTUVWXYZ" (0='2' .. 31='Z', omitting 0/1/I/O).
    expect(formatDevicePairingSasCode("00".repeat(32))).toBe("2222-2222");
    expect(formatDevicePairingSasCode("ff".repeat(32))).toBe("ZZZZ-ZZZZ");
    // 5-bit groups [1, 2, 3, 4, 5, 6, 7, 8] pack into leading 5 bytes 08 86 42 98 e8.
    expect(formatDevicePairingSasCode(`08864298e8${"00".repeat(27)}`)).toBe(
      "3456-789A",
    );
    // Bytes after the leading 40 bits (bytes 5..31) do not change the SAS code.
    expect(formatDevicePairingSasCode(`08864298e8${"ff".repeat(27)}`)).toBe(
      "3456-789A",
    );
    // 5-bit groups [16, 17, 18, 19, 20, 21, 22, 23] pack into 84 65 3a 56 d7
    // and exercise high bits across every byte boundary plus the I/O alphabet skips.
    expect(formatDevicePairingSasCode(`84653a56d7${"ab".repeat(27)}`)).toBe(
      "JKLM-NPQR",
    );
  });

  test("approval tag binds root identity and headStateHash to pairingNonce", () => {
    const pairingNonceHex = createDevicePairingNonceHex();
    const payload = {
      pairingId: "fedcba9876543210fedcba9876543210",
      userId: crypto.randomUUID(),
      rootSigningPublicKey: "root-signing-pub",
      rootRecoveryPublicKey: "root-recovery-pub",
      headStateHash: "a".repeat(64),
    };
    const approvalTag = computeDevicePairingApprovalTag({
      ...payload,
      pairingNonceHex,
    });

    expect(
      verifyDevicePairingApprovalTag({
        ...payload,
        pairingNonceHex,
        approvalTag,
      }),
    ).toBe(true);

    // Wrong nonce fails (attacker without QR cannot forge approval)
    expect(
      verifyDevicePairingApprovalTag({
        ...payload,
        pairingNonceHex: createDevicePairingNonceHex(),
        approvalTag,
      }),
    ).toBe(false);

    // Substituted root key fails
    expect(
      verifyDevicePairingApprovalTag({
        ...payload,
        rootSigningPublicKey: "attacker-root-pub",
        pairingNonceHex,
        approvalTag,
      }),
    ).toBe(false);

    // Substituted headStateHash fails
    expect(
      verifyDevicePairingApprovalTag({
        ...payload,
        headStateHash: "b".repeat(64),
        pairingNonceHex,
        approvalTag,
      }),
    ).toBe(false);
  });

  test("authorUserDeviceState supports renaming and clearing active device labels", async () => {
    const root = createUserRoot();
    const rootSigner = {
      kind: "root" as const,
      signingPrivateKey: root.rootSigningKeyPair.signingPrivateKey,
    };
    const laptop = generateUserDeviceKeys();
    const secret = createUserKeyEpochSecret();
    const genesis = await authorUserDeviceState({
      identity: root.identity,
      progress: null,
      addDevices: [
        {
          deviceId: laptop.deviceId,
          signingPublicKey: laptop.signingKeyPair.signingPublicKey,
          encapsulationPublicKey: laptop.encapsulationKeyPair.publicKey,
          label: "Initial Laptop",
          descriptor: null,
        },
      ],
      removeDeviceIds: [],
      keyEpochSecrets: [secret],
      signer: rootSigner,
      signedAt: "2026-12-04T00:00:00.000Z",
    });

    const renamed = await authorUserDeviceState({
      identity: root.identity,
      progress: genesis.progress,
      addDevices: [],
      removeDeviceIds: [],
      updateDeviceLabels: { [laptop.deviceId]: "Work MacBook" },
      keyEpochSecrets: [secret],
      signer: {
        kind: "device",
        deviceId: laptop.deviceId,
        signingPrivateKey: laptop.signingKeyPair.signingPrivateKey,
      },
      signedAt: "2026-12-04T00:01:00.000Z",
    });
    const renamedEntry = renamed.progress.head.devices.find(
      (device) => device.deviceId === laptop.deviceId,
    );
    expect(renamedEntry?.encryptedLabel).not.toBeNull();
    expect(
      await openUserDeviceLabel({
        secret,
        userId: root.identity.userId,
        deviceId: laptop.deviceId,
        encryptedLabel: renamedEntry?.encryptedLabel ?? "",
      }),
    ).toBe("Work MacBook");

    const cleared = await authorUserDeviceState({
      identity: root.identity,
      progress: renamed.progress,
      addDevices: [],
      removeDeviceIds: [],
      updateDeviceLabels: { [laptop.deviceId]: null },
      keyEpochSecrets: [secret],
      signer: {
        kind: "device",
        deviceId: laptop.deviceId,
        signingPrivateKey: laptop.signingKeyPair.signingPrivateKey,
      },
      signedAt: "2026-12-04T00:02:00.000Z",
    });
    const clearedEntry = cleared.progress.head.devices.find(
      (device) => device.deviceId === laptop.deviceId,
    );
    expect(clearedEntry?.encryptedLabel).toBeNull();

    await expect(
      authorUserDeviceState({
        identity: root.identity,
        progress: cleared.progress,
        addDevices: [],
        removeDeviceIds: [],
        updateDeviceLabels: { [crypto.randomUUID()]: "Ghost" },
        keyEpochSecrets: [secret],
        signer: rootSigner,
        signedAt: "2026-12-04T00:03:00.000Z",
      }),
    ).rejects.toThrow("kept active device");
  });
});
