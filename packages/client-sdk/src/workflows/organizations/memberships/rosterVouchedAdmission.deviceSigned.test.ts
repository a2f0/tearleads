import { expect, test } from "bun:test";
import { deviceSignerName } from "@tearleads/crypto";
import {
  evidence,
  GOOD_KEY,
  membersHistory,
  pin,
  VERIFIED_ADMIN_A,
} from "./rosterAdmission.testFixtures";
import { isRosterVouchedRecipient } from "./rosterVouchedAdmission";

const ADMIN_DEVICE_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_STATE_HASH = "a".repeat(64);
const ADMIN_DEVICE_FP = "f".repeat(64);

test("device-signed Members admission verifies through verifyDeviceSigner and fails with missing_dependency when absent", async () => {
  const fixture = await membersHistory([
    { members: { "admin-a": "c".repeat(64) }, signer: "admin-a" },
    {
      members: { "admin-a": "c".repeat(64), bob: GOOD_KEY },
      signer: "admin-a",
    },
  ]);
  const second = fixture.entries[1];
  if (!second) throw new Error("expected second entry");
  fixture.entries[1] = {
    ...second,
    state: {
      ...second.state,
      signerDeviceId: deviceSignerName({
        deviceId: ADMIN_DEVICE_ID,
        stateHash: ADMIN_STATE_HASH,
      }),
      signerUserKeyFingerprint: ADMIN_DEVICE_FP,
    },
  };

  const bobPin = await pin("bob", false, GOOD_KEY);

  // 1. Valid verifyDeviceSigner accepts Bob's admission.
  expect(
    await isRosterVouchedRecipient(
      "bob",
      evidence(
        fixture,
        { ...VERIFIED_ADMIN_A, bob: bobPin },
        {
          verifyDeviceSigner: async (userId, citation) =>
            userId === "admin-a" &&
            citation.deviceId === ADMIN_DEVICE_ID &&
            citation.stateHash === ADMIN_STATE_HASH &&
            citation.signingKeyFingerprint === ADMIN_DEVICE_FP,
        },
      ),
    ),
  ).toBe(true);

  // 2. Missing verifyDeviceSigner throws missing_dependency (not hash_mismatch).
  await expect(
    isRosterVouchedRecipient(
      "bob",
      evidence(fixture, { ...VERIFIED_ADMIN_A, bob: bobPin }),
    ),
  ).rejects.toMatchObject({ code: "missing_dependency" });

  // 3. Mismatched device signer throws hash_mismatch.
  await expect(
    isRosterVouchedRecipient(
      "bob",
      evidence(
        fixture,
        { ...VERIFIED_ADMIN_A, bob: bobPin },
        {
          verifyDeviceSigner: async () => false,
        },
      ),
    ),
  ).rejects.toMatchObject({ code: "hash_mismatch" });
});
