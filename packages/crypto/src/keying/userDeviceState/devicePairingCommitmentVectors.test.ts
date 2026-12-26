import { test } from "bun:test";
import { expectSingleOpVectorFile } from "../containerKek/containerKekScenario.testFixtures";
import { computeDevicePairingCommitment } from "./devicePairing";

type Pairing = Parameters<typeof computeDevicePairingCommitment>[0];

const pairing = {
  pairingId: "pairing-1",
  deviceId: "123e4567-e89b-42d3-a456-426614174000",
  signingPublicKey: "c2lnbmluZw==",
  encapsulationPublicKey: "ZW5jYXBzdWxhdGlvbg==",
};

const PAIRINGS: readonly (readonly [string, unknown])[] = [
  ["a pairing", pairing],
  [
    "a pairing with its keys in another order",
    Object.fromEntries(Object.entries(pairing).reverse()),
  ],
  [
    "a pairing with other fields",
    { ...pairing, selfSignature: "c2ln", unsaid: undefined },
  ],
  [
    "a pairing with an id of other scripts",
    { ...pairing, pairingId: "\u00e9\u{1f600}\ue000" },
  ],
  [
    "a pairing with two refused fields",
    { ...pairing, encapsulationPublicKey: undefined, deviceId: "d\ud800" },
  ],
  ["an empty pairing", {}],
];

test("the pairing commitment answers as its recorded vectors say", async () => {
  await expectSingleOpVectorFile<Pairing>({
    file: "device/pairing_commitment.jsonl",
    header: [
      "computeDevicePairingCommitment.",
      "Recorded from packages/crypto/src/keying/userDeviceState/devicePairing.ts",
      "at 384338cc1, before the core replaced it, under Bun 1.4.3.",
    ],
    op: "devicePairingCommitment",
    argument: "pairing",
    samples: PAIRINGS,
    probeBase: pairing,
    run: computeDevicePairingCommitment,
  });
});
