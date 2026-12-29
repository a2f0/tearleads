import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { transparencyLogs } from "@tearleads/api-shared/schema";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { signTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import { TransparencyCheckpointResponseSchema } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  deriveC2spLogVkeyFromSeed,
  reconstructC2spSignedNote,
} from "./c2spNote";
import {
  ensureActiveTransparencyLog,
  ensureActiveTransparencyLogFromEnv,
} from "./provisionActiveLog";
import { createTestEd25519KeyPair } from "./sequencerWitness.testFixtures";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

function makeSigningEnv(input: {
  readonly c2spSeedByte?: number | undefined;
  readonly logId: string;
  readonly mlDsaSeedByte: number;
}): NodeJS.ProcessEnv {
  const entry = {
    ...(input.c2spSeedByte === undefined
      ? {}
      : {
          c2spEd25519SeedBase64: Buffer.alloc(32, input.c2spSeedByte).toString(
            "base64",
          ),
        }),
    logId: input.logId,
    mlDsa87SeedBase64: Buffer.alloc(32, input.mlDsaSeedByte).toString("base64"),
  };
  return {
    TRANSPARENCY_ACTIVE_LOG_ID: input.logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([entry]),
  };
}

describe("ensureActiveTransparencyLog", () => {
  test("creates a greenfield active log matching Rust C2SP signing and verifies idempotently", async () => {
    const logId = `transparency.tearleads.com/v1/test/prov-${crypto.randomUUID()}`;
    const env = makeSigningEnv({
      c2spSeedByte: 0x62,
      logId,
      mlDsaSeedByte: 0x61,
    });

    const created = await ensureActiveTransparencyLogFromEnv(db, env);
    if (!created) {
      throw new Error("expected active transparency log to be created");
    }
    expect(created.status).toBe("created");
    expect(created.c2spLogVkey).toStartWith(`${logId}+`);

    // Derived c2spLogVkey matches Rust signTransparencyCheckpoint byte-for-byte.
    const mlDsa = generateSigningKeyPair(new Uint8Array(32).fill(0x61));
    const ed25519Seed = new Uint8Array(32).fill(0x62);
    const rustSigned = await signTransparencyCheckpoint({
      c2spEd25519Seed: ed25519Seed,
      issuedAt: "2026-12-29T12:00:00.000Z",
      logId,
      logMlDsa87PublicKey: mlDsa.signingPublicKey,
      logMlDsa87SecretKey: mlDsa.signingPrivateKey,
      logRoot: RFC6962_EMPTY_TREE_HASH,
      treeSize: 0,
    });
    const parsedCp = TransparencyCheckpointResponseSchema.parse(
      JSON.parse(rustSigned.checkpointJson),
    );
    const reconstructed = reconstructC2spSignedNote(
      parsedCp,
      created.c2spLogVkey ?? "",
    );
    expect(reconstructed.signedNote).toBe(rustSigned.c2spSignedNote ?? "");

    const verified = await ensureActiveTransparencyLogFromEnv(db, env);
    expect(verified).toEqual({ ...created, status: "verified" });
  });

  test("refuses non-active status, ML-DSA-87 key mismatch, and C2SP key mismatch", async () => {
    const logId = `transparency.tearleads.com/v1/test/prov-refuse-${crypto.randomUUID()}`;
    const env = makeSigningEnv({
      c2spSeedByte: 0x72,
      logId,
      mlDsaSeedByte: 0x71,
    });
    await ensureActiveTransparencyLogFromEnv(db, env);

    await expect(
      ensureActiveTransparencyLogFromEnv(
        db,
        makeSigningEnv({ c2spSeedByte: 0x72, logId, mlDsaSeedByte: 0x99 }),
      ),
    ).rejects.toThrow("ML-DSA-87 key fingerprint");

    await expect(
      ensureActiveTransparencyLogFromEnv(
        db,
        makeSigningEnv({ c2spSeedByte: 0x98, logId, mlDsaSeedByte: 0x71 }),
      ),
    ).rejects.toThrow("c2spLogVkey");

    await db
      .update(transparencyLogs)
      .set({ status: "retired" })
      .where(eq(transparencyLogs.logId, logId));

    await expect(ensureActiveTransparencyLogFromEnv(db, env)).rejects.toThrow(
      "status 'retired'",
    );
  });

  test("refuses witness policy that reuses the log's own C2SP Ed25519 key", async () => {
    const logId = `transparency.tearleads.com/v1/test/prov-wit-${crypto.randomUUID()}`;
    const mlDsa = generateSigningKeyPair(new Uint8Array(32).fill(0x81));
    const ed = createTestEd25519KeyPair(0x82);
    const derived = deriveC2spLogVkeyFromSeed(logId, ed.seed);
    expect(Buffer.from(derived.publicKey)).toEqual(Buffer.from(ed.publicKey));

    await expect(
      ensureActiveTransparencyLog(db, {
        logId,
        signingKey: {
          c2spEd25519Seed: ed.seed,
          logId,
          mlDsa87PublicKey: mlDsa.signingPublicKey,
          mlDsa87SecretKey: mlDsa.signingPrivateKey,
        },
        witnessPolicy: {
          logId,
          maxColludingFaults: 0,
          requestTimeoutMs: 5000,
          requiredWitnesses: 1,
          witnesses: [
            {
              ed25519PublicKey: ed.publicKey,
              submissionUrl: "https://witness.example/v1",
              witnessId: "witness.example/v1",
            },
          ],
        },
      }),
    ).rejects.toThrow("reuse the log's C2SP Ed25519 key");
  });
});
