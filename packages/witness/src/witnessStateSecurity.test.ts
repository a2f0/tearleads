import { describe, expect, mock, test } from "bun:test";
import { deriveEd25519KeyPairFromSeed } from "@tearleads/api-shared/c2sp";
import { generateCloudflareWitnessEnv } from "./envGenerator";
import {
  createMockDurableNamespace,
  MockDurableObjectBase,
  makeAddCheckpointBody,
  rfc6962Leaf,
  treeHash,
} from "./witnessWorker.testFixtures";

mock.module("cloudflare:workers", () => ({
  DurableObject: MockDurableObjectBase,
}));

const { handleWitnessFetch, WitnessLogState } = await import("./index");

describe("WitnessLogState Durable Object key binding", () => {
  test("preserves head across slot renames for the same witness seed and refuses DO key mismatch", async () => {
    let nextByte = 0x60;
    const bundle = generateCloudflareWitnessEnv({
      domain: "tearleads.com",
      generateLogSeeds: true,
      randomBytesFn: (len) => {
        const out = new Uint8Array(len).fill(nextByte);
        nextByte += 1;
        return out;
      },
      tier: "staging",
    });
    const signingEntries = JSON.parse(
      bundle.transparencyLogSigningConfigJson ?? "[]",
    ) as readonly { readonly c2spEd25519SeedBase64: string }[];
    const logKeys = deriveEd25519KeyPairFromSeed(
      new Uint8Array(
        Buffer.from(signingEntries[0]?.c2spEd25519SeedBase64 ?? "", "base64"),
      ),
    );
    const sharedEnv = {
      WITNESS_ALLOWED_LOGS_JSON: bundle.witnessAllowedLogsJson,
      WITNESS_SLOTS_JSON: bundle.witnessSlotsJson,
    };
    const namespace = createMockDurableNamespace(WitnessLogState, sharedEnv);
    const origin = bundle.activeLogId;
    const leaves = Array.from({ length: 4 }, (_, i) => rfc6962Leaf(i));

    const first = await handleWitnessFetch(
      new Request("https://witness-staging.tearleads.com/w1/add-checkpoint", {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 0,
          origin,
          proof: [],
          root: treeHash(leaves, 0, 3),
          treeSize: 3,
        }),
        method: "POST",
      }),
      { ...sharedEnv, WITNESS_LOG_STATE: namespace },
    );
    expect(first.status).toBe(200);

    // Rename slotId w1 -> w9 while keeping the exact same Ed25519 seed and
    // Durable Object namespace. A fresh old=0 conflicting submission MUST hit
    // the existing head and return 409 text/x.tlog.size with "3\n".
    const slots = JSON.parse(bundle.witnessSlotsJson) as {
      readonly ed25519SeedBase64: string;
      readonly slotId: string;
      readonly witnessId: string;
    }[];
    const firstSlot = slots[0];
    if (firstSlot === undefined) {
      throw new Error("Expected staging slot");
    }
    sharedEnv.WITNESS_SLOTS_JSON = JSON.stringify([
      {
        ed25519SeedBase64: firstSlot.ed25519SeedBase64,
        slotId: "w9",
        witnessId: firstSlot.witnessId,
      },
    ]);

    const conflicting = await handleWitnessFetch(
      new Request("https://witness-staging.tearleads.com/w9/add-checkpoint", {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 0,
          origin,
          proof: [],
          root: new Uint8Array(32).fill(0xfa),
          treeSize: 1,
        }),
        method: "POST",
      }),
      { ...sharedEnv, WITNESS_LOG_STATE: namespace },
    );
    expect(conflicting.status).toBe(409);
    expect(conflicting.headers.get("content-type")).toBe("text/x.tlog.size");
    expect(await conflicting.text()).toBe("3\n");

    // If Worker and DO momentarily observe different slot secrets during a
    // rotation, cosignCheckpoint refuses with 500 instead of signing under key
    // B against key A's stored head.
    const mismatchStub = namespace.get(
      namespace.idFromName("key-mismatch-check"),
    );
    const mismatch = await mismatchStub.cosignCheckpoint({
      expectedPublicKeyHex: "00".repeat(32),
      noteBody: `${origin}\n0\n${Buffer.from(treeHash(leaves, 0, 0)).toString("base64")}\n`,
      oldSize: 0,
      origin,
      proofNodesHex: [],
      rootHashHex: Buffer.from(treeHash(leaves, 0, 0)).toString("hex"),
      slotId: "w9",
      treeSize: 0,
    });
    expect(mismatch.status).toBe(500);
    expect(mismatch.body).toContain("Witness slot key mismatch");
  });
});
