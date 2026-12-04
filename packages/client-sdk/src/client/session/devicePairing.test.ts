import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  bytesToHex,
  generateUserDeviceKeys,
  KeyingVerificationError,
  signDevicePairingRequest,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createMockRequestFailure } from "@tearleads/test-utils";
import { createUser } from "../../../test/helpers/client/deviceEnrollmentFixtures";
import type { DeviceEnrollmentInput } from "./deviceEnrollment";
import { listUserDevices } from "./deviceManagement";
import {
  approveDevicePairing,
  cancelDevicePairing,
  type DevicePairingApproverInput,
  inspectDevicePairing,
  pollDevicePairing,
  startDevicePairing,
} from "./devicePairing";
import { renameUserDevice } from "./deviceRename";

interface PairingServerRecord {
  deviceId: string;
  encapsulationPublicKey: string;
  expiresAt: string;
  pairingId: string;
  selfSignature: string;
  signingPublicKey: string;
  statusToken: string;
  completed?: {
    approvalTag: string;
    headStateHash: string;
    rootRecoveryPublicKey: string;
    rootSigningPublicKey: string;
    userId: string;
  };
}

function notFoundFailure() {
  return createMockRequestFailure({
    message: "not found",
    status: 404,
  });
}

type PairingTestApi = DevicePairingApproverInput["api"] &
  Pick<
    ApiClient,
    | "cancelDevicePairingResult"
    | "createDevicePairingResult"
    | "getDevicePairingStatusResult"
  >;

function attachInMemoryPairingRendezvous(
  baseApi: DeviceEnrollmentInput["api"],
): {
  api: PairingTestApi;
  records: Map<string, PairingServerRecord>;
} {
  const records = new Map<string, PairingServerRecord>();
  const api: PairingTestApi = {
    ...baseApi,
    createDevicePairingResult: async (body) => {
      const pairingId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
      const statusToken = bytesToHex(
        crypto.getRandomValues(new Uint8Array(32)),
      );
      const expiresAt = new Date(Date.now() + 300_000).toISOString();
      records.set(pairingId, {
        ...body,
        expiresAt,
        pairingId,
        statusToken,
      });
      return {
        data: { expiresAt, pairingId, statusToken },
        ok: true as const,
        status: 200,
      };
    },
    getDevicePairingResult: async (pairingId) => {
      const record = records.get(pairingId);
      if (!record || record.completed) {
        return notFoundFailure();
      }
      return {
        data: {
          deviceId: record.deviceId,
          encapsulationPublicKey: record.encapsulationPublicKey,
          expiresAt: record.expiresAt,
          pairingId: record.pairingId,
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
        return notFoundFailure();
      }
      record.completed = body;
      return {
        data: { pairingId, status: "completed" as const },
        ok: true as const,
        status: 200,
      };
    },
    getDevicePairingStatusResult: async (pairingId, statusToken) => {
      const record = records.get(pairingId);
      if (!record || record.statusToken !== statusToken) {
        return notFoundFailure();
      }
      if (!record.completed) {
        return {
          data: {
            expiresAt: record.expiresAt,
            pairingId,
            status: "pending" as const,
          },
          ok: true as const,
          status: 200,
        };
      }
      return {
        data: {
          ...record.completed,
          expiresAt: record.expiresAt,
          pairingId,
          status: "completed" as const,
        },
        ok: true as const,
        status: 200,
      };
    },
    cancelDevicePairingResult: async (pairingId, statusToken) => {
      const record = records.get(pairingId);
      if (!record || record.statusToken !== statusToken) {
        return notFoundFailure();
      }
      records.delete(pairingId);
      return {
        data: { cancelled: true as const },
        ok: true as const,
        status: 200,
      };
    },
  };
  return { api, records };
}

describe("client-sdk device rename and public-key pairing", () => {
  test("renaming an active device seals and decrypts its label in listUserDevices", async () => {
    const user = await createUser();
    const laptop = await user.install("rename-laptop");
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

  test("full mutually-authenticated pairing adds device with label and delivers verified root", async () => {
    const user = await createUser();
    const laptop = await user.install("pair-laptop");
    try {
      await laptop.enroll();
      const { api } = attachInMemoryPairingRendezvous(laptop.input.api);
      const laptopInput = { ...laptop.input, api };

      const started = await startDevicePairing(api);
      expect(await pollDevicePairing(api, started)).toMatchObject({
        status: "pending",
      });

      const inspected = await inspectDevicePairing(laptopInput, started.token);
      expect(inspected.status).toBe("ready");
      if (inspected.status !== "ready") return;
      expect(inspected.candidate.sasCode).toBe(started.sasCode);
      expect(inspected.candidate.deviceId).toBe(started.deviceKeys.deviceId);

      const approved = await approveDevicePairing(
        laptopInput,
        inspected.candidate,
        { label: "Alice's Phone" },
      );
      expect(approved).toEqual({
        deviceId: started.deviceKeys.deviceId,
        status: "approved",
      });

      const devices = await listUserDevices(laptopInput);
      expect(devices).toHaveLength(2);
      expect(
        devices.find((d) => d.deviceId === started.deviceKeys.deviceId),
      ).toMatchObject({
        deviceId: started.deviceKeys.deviceId,
        isThisInstall: false,
        label: "Alice's Phone",
      });

      const polled = await pollDevicePairing(api, started);
      expect(polled.status).toBe("completed");
      if (polled.status !== "completed") return;
      expect(polled.userId).toBe(laptop.input.userId);
      expect(bytesToBase64(polled.rootSigningPublicKey)).toBe(
        bytesToBase64(laptop.input.rootSigningKeyPair.signingPublicKey),
      );
      expect(bytesToBase64(polled.rootRecoveryPublicKey)).toBe(
        bytesToBase64(laptop.input.rootRecoveryKeyPair.publicKey),
      );

      await cancelDevicePairing(api, started);
      expect(await pollDevicePairing(api, started)).toEqual({
        status: "expired",
      });
    } finally {
      user.close();
    }
  });

  test("detects dishonest server substituting keys or root identity", async () => {
    const user = await createUser();
    const laptop = await user.install("dishonest-laptop");
    try {
      await laptop.enroll();
      const { api, records } = attachInMemoryPairingRendezvous(
        laptop.input.api,
      );
      const laptopInput = { ...laptop.input, api };

      const started = await startDevicePairing(api);

      // 1. Server swaps in an attacker's valid self-signed device keys.
      const attackerDevice = generateUserDeviceKeys();
      const record = records.get(started.pairingId);
      if (!record) throw new Error("expected record");
      const original = { ...record };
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
        inspectDevicePairing(laptopInput, started.token),
      ).rejects.toMatchObject({ code: "hash_mismatch" });

      // Restore genuine record, approve legitimately, then tamper with completed root key.
      Object.assign(record, original);
      const inspected = await inspectDevicePairing(laptopInput, started.token);
      if (inspected.status !== "ready") throw new Error("expected ready");
      expect(
        await approveDevicePairing(laptopInput, inspected.candidate),
      ).toMatchObject({ status: "approved" });

      if (!record.completed) throw new Error("expected completed");
      record.completed.rootSigningPublicKey = bytesToBase64(
        attackerDevice.signingKeyPair.signingPublicKey,
      );

      await expect(pollDevicePairing(api, started)).rejects.toBeInstanceOf(
        KeyingVerificationError,
      );
    } finally {
      user.close();
    }
  });

  test("refuses expired pairing before mutating chain, distinguishes committed_not_delivered, and bounds UTF-8 labels", async () => {
    const user = await createUser();
    const laptop = await user.install("edge-laptop");
    try {
      await laptop.enroll();
      const { api, records } = attachInMemoryPairingRendezvous(
        laptop.input.api,
      );
      const laptopInput = { ...laptop.input, api };

      // 1. Over-limit UTF-8 emoji label returns unavailable outcome instead of throwing.
      const held = await laptop.held();
      if (!held) throw new Error("expected enrolled laptop");
      expect(
        await renameUserDevice(laptopInput, held.deviceId, "🔐".repeat(40)),
      ).toMatchObject({ status: "unavailable" });

      // 2. Expired rendezvous returns not_found without adding the device to the chain.
      const expiredStart = await startDevicePairing(api);
      const inspectedExpired = await inspectDevicePairing(
        laptopInput,
        expiredStart.token,
      );
      if (inspectedExpired.status !== "ready")
        throw new Error("expected ready");
      records.delete(expiredStart.pairingId);

      expect(
        await approveDevicePairing(laptopInput, inspectedExpired.candidate),
      ).toEqual({ status: "not_found" });
      expect(await listUserDevices(laptopInput)).toHaveLength(1);

      // 3. Complete failing with 404 after commit reports committed_not_delivered.
      const raceStart = await startDevicePairing(api);
      const inspectedRace = await inspectDevicePairing(
        laptopInput,
        raceStart.token,
      );
      if (inspectedRace.status !== "ready") throw new Error("expected ready");
      const raceApi = {
        ...api,
        completeDevicePairingResult: async () => notFoundFailure(),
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
    } finally {
      user.close();
    }
  });
});
