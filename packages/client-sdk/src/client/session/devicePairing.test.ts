import { describe, expect, test } from "bun:test";
import {
  bytesToHex,
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  formatDevicePairingSasCode,
  formatDevicePairingToken,
  generateUserDeviceKeys,
  KeyingVerificationError,
  sealDevicePairingDescriptor,
  signDevicePairingRequest,
  verifyDevicePairingApprovalTag,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createMockRequestFailure } from "@tearleads/test-utils";
import { createUser } from "../../../test/helpers/client/deviceEnrollmentFixtures";
import type { DeviceEnrollmentInput } from "./deviceEnrollment";
import { listUserDevices } from "./deviceManagement";
import {
  approveDevicePairing,
  type DevicePairingApproverInput,
  inspectDevicePairing,
} from "./devicePairing";
import { renameUserDevice } from "./deviceRename";

interface PairingServerRecord {
  deviceId: string;
  encapsulationPublicKey: string;
  expiresAt: string;
  pairingId: string;
  sealedDescriptor: string | null;
  selfSignature: string;
  signingPublicKey: string;
  completed?: {
    approvalTag: string;
    headStateHash: string;
    rootRecoveryPublicKey: string;
    rootSigningPublicKey: string;
    userId: string;
  };
}

function httpFailure(status: number, message: string) {
  return createMockRequestFailure({ message, status });
}

type PairingTestApi = DevicePairingApproverInput["api"];

function createInMemoryPairingRendezvous(
  baseApi: DeviceEnrollmentInput["api"],
): {
  api: PairingTestApi;
  records: Map<string, PairingServerRecord>;
  openNewDeviceSession: () => {
    device: ReturnType<typeof generateUserDeviceKeys>;
    pairingId: string;
    pairingNonceHex: string;
    sasCode: string;
    token: string;
  };
} {
  const records = new Map<string, PairingServerRecord>();
  const openNewDeviceSession = () => {
    const device = generateUserDeviceKeys();
    const signingPublicKey = bytesToBase64(
      device.signingKeyPair.signingPublicKey,
    );
    const encapsulationPublicKey = bytesToBase64(
      device.encapsulationKeyPair.publicKey,
    );
    const selfSignature = signDevicePairingRequest({
      deviceId: device.deviceId,
      encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
      signingPrivateKey: device.signingKeyPair.signingPrivateKey,
      signingPublicKey: device.signingKeyPair.signingPublicKey,
    });
    const pairingId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    records.set(pairingId, {
      deviceId: device.deviceId,
      encapsulationPublicKey,
      expiresAt,
      pairingId,
      sealedDescriptor: null,
      selfSignature,
      signingPublicKey,
    });
    const pairingNonceHex = createDevicePairingNonceHex();
    const commitmentHex = computeDevicePairingCommitment({
      deviceId: device.deviceId,
      encapsulationPublicKey,
      pairingId,
      signingPublicKey,
    });
    return {
      device,
      pairingId,
      pairingNonceHex,
      sasCode: formatDevicePairingSasCode(commitmentHex),
      token: formatDevicePairingToken({
        commitmentHex,
        pairingId,
        pairingNonceHex,
        version: 1,
      }),
    };
  };

  const api: PairingTestApi = {
    ...baseApi,
    getDevicePairingResult: async (pairingId) => {
      const record = records.get(pairingId);
      if (!record || record.completed) {
        return httpFailure(404, "not found");
      }
      return {
        data: {
          deviceId: record.deviceId,
          encapsulationPublicKey: record.encapsulationPublicKey,
          expiresAt: record.expiresAt,
          pairingId: record.pairingId,
          sealedDescriptor: record.sealedDescriptor,
          selfSignature: record.selfSignature,
          signingPublicKey: record.signingPublicKey,
        },
        ok: true as const,
        status: 200,
      };
    },
    completeDevicePairingResult: async (pairingId, body) => {
      const record = records.get(pairingId);
      if (!record || record.completed) {
        return httpFailure(404, "not found");
      }
      record.completed = body;
      return {
        data: { pairingId, status: "completed" as const },
        ok: true as const,
        status: 200,
      };
    },
  };
  return { api, openNewDeviceSession, records };
}

describe("client-sdk device rename and public-key pairing", () => {
  test("renaming seals labels readable by both enrolled and unenrolled root-recovery installs", async () => {
    const user = await createUser();
    const laptop = await user.install("rename-laptop");
    const unenrolled = await user.install("rename-unenrolled");
    try {
      await laptop.enroll();
      const held = await laptop.held();
      if (!held) throw new Error("expected enrolled laptop");

      expect(
        await renameUserDevice(laptop.input, held.deviceId, "  Work Laptop  "),
      ).toEqual({
        label: "Work Laptop",
        status: "renamed",
      });
      expect(await listUserDevices(laptop.input)).toMatchObject([
        { deviceId: held.deviceId, isThisInstall: true, label: "Work Laptop" },
      ]);
      // Unenrolled install decrypts the sealed label via root recovery fallback.
      expect(await listUserDevices(unenrolled.input)).toMatchObject([
        { deviceId: held.deviceId, isThisInstall: false, label: "Work Laptop" },
      ]);

      expect(
        await renameUserDevice(laptop.input, held.deviceId, "   "),
      ).toEqual({
        label: null,
        status: "renamed",
      });
      expect(await listUserDevices(laptop.input)).toMatchObject([
        { deviceId: held.deviceId, isThisInstall: true, label: null },
      ]);

      expect(
        await renameUserDevice(laptop.input, crypto.randomUUID(), "Ghost"),
      ).toEqual({ status: "not_active" });
    } finally {
      user.close();
    }
  });

  test("full mutually-authenticated pairing adds device with label and authenticates root payload", async () => {
    const user = await createUser();
    const laptop = await user.install("pair-laptop");
    try {
      await laptop.enroll();
      const { api, openNewDeviceSession, records } =
        createInMemoryPairingRendezvous(laptop.input.api);
      const laptopInput = { ...laptop.input, api };

      const session = openNewDeviceSession();
      const inspected = await inspectDevicePairing(laptopInput, session.token);
      expect(inspected.status).toBe("ready");
      if (inspected.status !== "ready") return;
      expect(inspected.candidate.sasCode).toBe(session.sasCode);
      expect(inspected.candidate.deviceId).toBe(session.device.deviceId);

      const approved = await approveDevicePairing(
        laptopInput,
        inspected.candidate,
        { label: "Alice's Phone" },
      );
      expect(approved).toEqual({
        deviceId: session.device.deviceId,
        status: "approved",
      });

      const devices = await listUserDevices(laptopInput);
      expect(devices).toHaveLength(2);
      expect(
        devices.find((d) => d.deviceId === session.device.deviceId),
      ).toMatchObject({
        deviceId: session.device.deviceId,
        isThisInstall: false,
        label: "Alice's Phone",
      });

      const completed = records.get(session.pairingId)?.completed;
      if (!completed) throw new Error("expected completed record");
      expect(completed.userId).toBe(laptop.input.userId);
      expect(
        verifyDevicePairingApprovalTag({
          ...completed,
          pairingId: session.pairingId,
          pairingNonceHex: session.pairingNonceHex,
        }),
      ).toBe(true);
    } finally {
      user.close();
    }
  });

  test("the approver opens the reported descriptor and seals the confirmed one", async () => {
    const user = await createUser();
    const laptop = await user.install("descriptor-laptop");
    try {
      await laptop.enroll();
      const { api, openNewDeviceSession, records } =
        createInMemoryPairingRendezvous(laptop.input.api);
      const laptopInput = { ...laptop.input, api };
      const session = openNewDeviceSession();
      const record = records.get(session.pairingId);
      if (!record) throw new Error("expected pending record");
      const seal = (pairingNonceHex: string) =>
        sealDevicePairingDescriptor({
          descriptor: { os: "iOS 19.1", platform: "ios" },
          deviceId: session.device.deviceId,
          pairingNonceHex,
        });

      // Sealed under any nonce but the scanned one, only the server wrote it.
      record.sealedDescriptor = await seal(createDevicePairingNonceHex());
      await expect(
        inspectDevicePairing(laptopInput, session.token),
      ).rejects.toBeInstanceOf(KeyingVerificationError);

      record.sealedDescriptor = await seal(session.pairingNonceHex);
      const inspected = await inspectDevicePairing(laptopInput, session.token);
      if (inspected.status !== "ready") throw new Error("expected candidate");
      expect(inspected.candidate.reportedDescriptor).toEqual({
        os: "iOS 19.1",
        platform: "ios",
      });

      expect(
        await approveDevicePairing(laptopInput, inspected.candidate, {
          descriptor: { os: "x".repeat(65), platform: "ios" },
        }),
      ).toMatchObject({ status: "unavailable" });
      expect(
        await approveDevicePairing(laptopInput, inspected.candidate, {
          descriptor: { os: "  iPadOS 19.2 ", platform: "ios" },
          label: "Tablet",
        }),
      ).toEqual({ deviceId: session.device.deviceId, status: "approved" });
      expect(await listUserDevices(laptopInput)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ descriptor: null, isThisInstall: true }),
          expect.objectContaining({
            descriptor: { os: "iPadOS 19.2", platform: "ios" },
            deviceId: session.device.deviceId,
            label: "Tablet",
          }),
        ]),
      );
    } finally {
      user.close();
    }
  });

  test("detects dishonest server substituting keys", async () => {
    const user = await createUser();
    const laptop = await user.install("dishonest-laptop");
    try {
      await laptop.enroll();
      const { api, openNewDeviceSession, records } =
        createInMemoryPairingRendezvous(laptop.input.api);
      const laptopInput = { ...laptop.input, api };

      const session = openNewDeviceSession();
      const attackerDevice = generateUserDeviceKeys();
      const record = records.get(session.pairingId);
      if (!record) throw new Error("expected record");
      record.deviceId = attackerDevice.deviceId;
      record.signingPublicKey = bytesToBase64(
        attackerDevice.signingKeyPair.signingPublicKey,
      );
      record.encapsulationPublicKey = bytesToBase64(
        attackerDevice.encapsulationKeyPair.publicKey,
      );
      record.selfSignature = signDevicePairingRequest({
        deviceId: attackerDevice.deviceId,
        encapsulationPublicKey: attackerDevice.encapsulationKeyPair.publicKey,
        signingPrivateKey: attackerDevice.signingKeyPair.signingPrivateKey,
        signingPublicKey: attackerDevice.signingKeyPair.signingPublicKey,
      });

      await expect(
        inspectDevicePairing(laptopInput, session.token),
      ).rejects.toMatchObject({ code: "hash_mismatch" });
    } finally {
      user.close();
    }
  });

  test("retries cleanly through alreadyActive on transient complete failure and head-move 409", async () => {
    const user = await createUser();
    const laptop = await user.install("retry-laptop");
    try {
      await laptop.enroll();
      const { api, openNewDeviceSession } = createInMemoryPairingRendezvous(
        laptop.input.api,
      );

      // 1. Transient 503 on complete -> user retries approveDevicePairing ->
      //    reuses head via alreadyActive without adding a duplicate device.
      const s1 = openNewDeviceSession();
      const inspected1 = await inspectDevicePairing(
        { ...laptop.input, api },
        s1.token,
      );
      if (inspected1.status !== "ready") throw new Error("expected ready");

      let completeCalls = 0;
      const flakyApi: PairingTestApi = {
        ...api,
        completeDevicePairingResult: async (pairingId, body, opts) => {
          completeCalls += 1;
          if (completeCalls === 1) return httpFailure(503, "try again");
          return api.completeDevicePairingResult(pairingId, body, opts);
        },
      };
      expect(
        await approveDevicePairing(
          { ...laptop.input, api: flakyApi },
          inspected1.candidate,
        ),
      ).toEqual({ reason: "try again", status: "unavailable" });
      expect(
        await approveDevicePairing(
          { ...laptop.input, api: flakyApi },
          inspected1.candidate,
        ),
      ).toEqual({ deviceId: s1.device.deviceId, status: "approved" });
      expect(await listUserDevices({ ...laptop.input, api })).toHaveLength(2);

      // 2. Stale-head 409 on complete automatically retries inside approveDevicePairing.
      const s2 = openNewDeviceSession();
      const inspected2 = await inspectDevicePairing(
        { ...laptop.input, api },
        s2.token,
      );
      if (inspected2.status !== "ready") throw new Error("expected ready");

      let headMoveCalls = 0;
      const headMoveApi: PairingTestApi = {
        ...api,
        completeDevicePairingResult: async (pairingId, body, opts) => {
          headMoveCalls += 1;
          if (headMoveCalls === 1) {
            return httpFailure(
              409,
              "Committed device state head does not match the current head",
            );
          }
          return api.completeDevicePairingResult(pairingId, body, opts);
        },
      };
      expect(
        await approveDevicePairing(
          { ...laptop.input, api: headMoveApi },
          inspected2.candidate,
        ),
      ).toEqual({ deviceId: s2.device.deviceId, status: "approved" });
      expect(headMoveCalls).toBe(2);
      expect(await listUserDevices({ ...laptop.input, api })).toHaveLength(3);
    } finally {
      user.close();
    }
  });

  test("refuses expired pairing before mutating chain, distinguishes committed_not_delivered, and bounds UTF-8 labels", async () => {
    const user = await createUser();
    const laptop = await user.install("edge-laptop");
    try {
      await laptop.enroll();
      const { api, openNewDeviceSession, records } =
        createInMemoryPairingRendezvous(laptop.input.api);
      const laptopInput = { ...laptop.input, api };

      // 1. Over-limit UTF-8 emoji label returns unavailable outcome instead of throwing.
      const held = await laptop.held();
      if (!held) throw new Error("expected enrolled laptop");
      expect(
        await renameUserDevice(laptopInput, held.deviceId, "🔐".repeat(40)),
      ).toMatchObject({ status: "unavailable" });

      // 2. Expired rendezvous returns not_found without adding the device to the chain.
      const expiredSession = openNewDeviceSession();
      const inspectedExpired = await inspectDevicePairing(
        laptopInput,
        expiredSession.token,
      );
      if (inspectedExpired.status !== "ready")
        throw new Error("expected ready");
      records.delete(expiredSession.pairingId);

      expect(
        await approveDevicePairing(laptopInput, inspectedExpired.candidate),
      ).toEqual({ status: "not_found" });
      expect(await listUserDevices(laptopInput)).toHaveLength(1);

      // 3. Complete failing with 404 after commit reports committed_not_delivered.
      const raceSession = openNewDeviceSession();
      const inspectedRace = await inspectDevicePairing(
        laptopInput,
        raceSession.token,
      );
      if (inspectedRace.status !== "ready") throw new Error("expected ready");
      const raceApi: PairingTestApi = {
        ...api,
        completeDevicePairingResult: async () => httpFailure(404, "not found"),
      };
      expect(
        await approveDevicePairing(
          { ...laptopInput, api: raceApi },
          inspectedRace.candidate,
        ),
      ).toEqual({
        deviceId: inspectedRace.candidate.deviceId,
        status: "committed_not_delivered",
      });

      // 4. Server tampering with selfSignature between inspect and approve is rejected.
      const tamperSession = openNewDeviceSession();
      const inspectedTamper = await inspectDevicePairing(
        laptopInput,
        tamperSession.token,
      );
      if (inspectedTamper.status !== "ready") throw new Error("expected ready");
      const tamperRecord = records.get(tamperSession.pairingId);
      if (!tamperRecord) throw new Error("expected tamper record");
      tamperRecord.selfSignature = bytesToBase64(new Uint8Array(64).fill(0xaa));
      await expect(
        approveDevicePairing(laptopInput, inspectedTamper.candidate),
      ).rejects.toThrow(KeyingVerificationError);
    } finally {
      user.close();
    }
  });
});
