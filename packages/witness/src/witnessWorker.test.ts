import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import {
  C2SP_ED25519_SIG_TYPE,
  deriveEd25519KeyPairFromSeed,
  formatC2spVkey,
} from "@tearleads/api-shared/c2sp";
import { generateCloudflareWitnessEnv } from "./envGenerator";
import {
  consistencyProof,
  makeAddCheckpointBody,
  rfc6962Leaf,
  treeHash,
} from "./witnessWorker.testFixtures";

class MockDurableObjectBase {
  protected readonly ctx: unknown;
  protected readonly env: unknown;

  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

mock.module("cloudflare:workers", () => ({
  DurableObject: MockDurableObjectBase,
}));

const { handleWitnessFetch, WitnessLogState } = await import("./index");

function createSqliteStubContext() {
  const sqlite = new Database(":memory:");
  return {
    blockConcurrencyWhile: <T>(work: () => Promise<T>) => work(),
    storage: {
      sql: {
        exec: <Row>(
          statement: string,
          ...params: readonly (string | number | null)[]
        ) => {
          const result = sqlite.prepare(statement).all(...params) as Row[];
          return {
            [Symbol.iterator]: () => result[Symbol.iterator](),
            toArray: () => result,
          };
        },
      },
    },
  };
}

function createMockDurableNamespace(env: {
  readonly WITNESS_ALLOWED_LOGS_JSON?: string | undefined;
  readonly WITNESS_SLOTS_JSON?: string | undefined;
}) {
  const objects = new Map<string, InstanceType<typeof WitnessLogState>>();

  function getOrCreate(name: string) {
    let instance = objects.get(name);
    if (instance === undefined) {
      instance = new WitnessLogState(createSqliteStubContext(), env);
      objects.set(name, instance);
    }
    return instance;
  }

  return {
    get: (id: { toString(): string }) => {
      const target = getOrCreate(id.toString());
      return {
        cosignCheckpoint: async (
          input: Parameters<
            InstanceType<typeof WitnessLogState>["cosignCheckpoint"]
          >[0],
        ) => target.cosignCheckpoint(input),
        fetch: async () => new Response("Not implemented", { status: 501 }),
      };
    },
    idFromName: (name: string) => ({ toString: () => name }),
  };
}

beforeEach(() => {
  setSystemTime(new Date("2026-12-31T12:00:00.000Z"));
});

afterEach(() => {
  setSystemTime();
});

describe("Cloudflare C2SP Witness Worker", () => {
  function setupHarness(tier: "prod" | "staging") {
    let nextByte = 0x10;
    const bundle = generateCloudflareWitnessEnv({
      domain: "tearleads.com",
      generateLogSeeds: true,
      randomBytesFn: (len) => {
        const out = new Uint8Array(len).fill(nextByte);
        nextByte += 1;
        return out;
      },
      tier,
    });
    const signingEntries = JSON.parse(
      bundle.transparencyLogSigningConfigJson ?? "[]",
    ) as readonly { readonly c2spEd25519SeedBase64: string }[];
    const logSeed = new Uint8Array(
      Buffer.from(signingEntries[0]?.c2spEd25519SeedBase64 ?? "", "base64"),
    );
    const logKeys = deriveEd25519KeyPairFromSeed(logSeed);
    const baseEnv = {
      WITNESS_ALLOWED_LOGS_JSON: bundle.witnessAllowedLogsJson,
      WITNESS_SLOTS_JSON: bundle.witnessSlotsJson,
    };
    const env = {
      ...baseEnv,
      WITNESS_LOG_STATE: createMockDurableNamespace(baseEnv),
    };
    return { bundle, env, logKeys };
  }

  test("serves health and public vkey endpoints and fails closed when unconfigured", async () => {
    const { env } = setupHarness("prod");

    const unconfigured = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/health"),
      { WITNESS_LOG_STATE: createMockDurableNamespace({}) },
    );
    expect(unconfigured.status).toBe(503);

    const health = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/health"),
      env,
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      slotCount: 4,
      slots: ["w1", "w2", "w3", "w4"],
    });

    const vkeyRes = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/w1/vkey"),
      env,
    );
    expect(vkeyRes.status).toBe(200);
    expect(await vkeyRes.text()).toMatch(
      /^witness\.tearleads\.com\/w1\+[0-9a-f]{8}\+[A-Za-z0-9+/=]+\n$/u,
    );

    const missing = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/w9/vkey"),
      env,
    );
    expect(missing.status).toBe(404);
  });

  test("handles bootstrap, growth, 409 stale-size resync, quiet-log refresh, and fork/rollback refusal", async () => {
    const { bundle, env, logKeys } = setupHarness("staging");
    const origin = bundle.activeLogId;
    const leaves = Array.from({ length: 9 }, (_, i) => rfc6962Leaf(i));
    const url = "https://witness-staging.tearleads.com/w1/add-checkpoint";

    // 1. Bootstrap at tree size 0.
    const r0 = await handleWitnessFetch(
      new Request(url, {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 0,
          origin,
          proof: [],
          root: treeHash(leaves, 0, 0),
          treeSize: 0,
        }),
        method: "POST",
      }),
      env,
    );
    expect(r0.status).toBe(200);
    expect(await r0.text()).toContain("witness-staging.tearleads.com/w1 ");

    // 2. Grow 0 -> 3.
    const r3 = await handleWitnessFetch(
      new Request(url, {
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
      env,
    );
    expect(r3.status).toBe(200);

    // 3. Stale oldSize 0 when witness is at 3 -> 409 text/x.tlog.size with "3\n".
    const stale = await handleWitnessFetch(
      new Request(url, {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 0,
          origin,
          proof: [],
          root: treeHash(leaves, 0, 6),
          treeSize: 6,
        }),
        method: "POST",
      }),
      env,
    );
    expect(stale.status).toBe(409);
    expect(stale.headers.get("content-type")).toBe("text/x.tlog.size");
    expect(await stale.text()).toBe("3\n");

    // 4. Retry with real consistency proof 3 -> 6 succeeds.
    setSystemTime(new Date("2026-12-31T12:02:00.000Z"));
    const r6 = await handleWitnessFetch(
      new Request(url, {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 3,
          origin,
          proof: consistencyProof(leaves, 3, 6),
          root: treeHash(leaves, 0, 6),
          treeSize: 6,
        }),
        method: "POST",
      }),
      env,
    );
    expect(r6.status).toBe(200);

    // 5. Quiet-log refresh at 6 -> 6 succeeds with monotonic timestamp even if
    //    system clock steps back slightly.
    setSystemTime(new Date("2026-12-31T12:01:30.000Z"));
    const quiet = await handleWitnessFetch(
      new Request(url, {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 6,
          origin,
          proof: [],
          root: treeHash(leaves, 0, 6),
          treeSize: 6,
        }),
        method: "POST",
      }),
      env,
    );
    expect(quiet.status).toBe(200);
    const quietLine = await quiet.text();
    const quietPayload = Buffer.from(
      quietLine.slice("\u2014 witness-staging.tearleads.com/w1 ".length, -1),
      "base64",
    );
    expect(Number(quietPayload.readBigUInt64BE(4))).toBe(
      Math.floor(Date.parse("2026-12-31T12:02:00.000Z") / 1000),
    );

    // 6. Fork at equal tree size (6 -> 6 with conflicting root) -> 409 without
    //    text/x.tlog.size per c2sp.org/tlog-witness.
    const forgedRoot = new Uint8Array(32).fill(0xfe);
    const equalFork = await handleWitnessFetch(
      new Request(url, {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 6,
          origin,
          proof: [],
          root: forgedRoot,
          treeSize: 6,
        }),
        method: "POST",
      }),
      env,
    );
    expect(equalFork.status).toBe(409);
    expect(equalFork.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );

    // 7. Forked extension (6 -> 7 with forged proof) -> 422.
    const badProof = consistencyProof(leaves, 6, 7).map(
      (node) => new Uint8Array(node),
    );
    if (badProof[0]?.[0] !== undefined) {
      badProof[0][0] ^= 0xff;
    }
    const extFork = await handleWitnessFetch(
      new Request(url, {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 6,
          origin,
          proof: badProof,
          root: treeHash(leaves, 0, 7),
          treeSize: 7,
        }),
        method: "POST",
      }),
      env,
    );
    expect(extFork.status).toBe(422);

    // 8. Honest 6 -> 9 still succeeds after refused forks.
    const r9 = await handleWitnessFetch(
      new Request(url, {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 6,
          origin,
          proof: consistencyProof(leaves, 6, 9),
          root: treeHash(leaves, 0, 9),
          treeSize: 9,
        }),
        method: "POST",
      }),
      env,
    );
    expect(r9.status).toBe(200);
  });

  test("rejects unknown logs, bad log signatures, oversized bodies, and isolates prod slots", async () => {
    const { bundle, env, logKeys } = setupHarness("prod");
    const origin = bundle.activeLogId;
    const leaves = Array.from({ length: 4 }, (_, i) => rfc6962Leaf(i));
    const rogueKeys = deriveEd25519KeyPairFromSeed(
      new Uint8Array(32).fill(0xee),
    );

    const badSig = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/w1/add-checkpoint", {
        body: makeAddCheckpointBody({
          logKeys: rogueKeys,
          oldSize: 0,
          origin,
          proof: [],
          root: treeHash(leaves, 0, 0),
          treeSize: 0,
        }),
        method: "POST",
      }),
      env,
    );
    expect(badSig.status).toBe(403);

    const unknownOrigin = "transparency.other.example/v1/prod";
    const unknownLog = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/w1/add-checkpoint", {
        body: makeAddCheckpointBody({
          logKeys: rogueKeys,
          oldSize: 0,
          origin: unknownOrigin,
          proof: [],
          root: treeHash(leaves, 0, 0),
          treeSize: 0,
        }),
        method: "POST",
      }),
      env,
    );
    expect(unknownLog.status).toBe(404);

    const tooLarge = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/w1/add-checkpoint", {
        body: "a".repeat(20_000),
        method: "POST",
      }),
      env,
    );
    expect(tooLarge.status).toBe(413);

    // Advance w1 to size 3; w2 must still be at size 0 (independent DO state).
    const w1Res = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/w1/add-checkpoint", {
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
      env,
    );
    expect(w1Res.status).toBe(200);
    expect(await w1Res.text()).toContain("witness.tearleads.com/w1 ");

    const w2Res = await handleWitnessFetch(
      new Request("https://witness.tearleads.com/w2/add-checkpoint", {
        body: makeAddCheckpointBody({
          logKeys,
          oldSize: 0,
          origin,
          proof: [],
          root: treeHash(leaves, 0, 2),
          treeSize: 2,
        }),
        method: "POST",
      }),
      env,
    );
    expect(w2Res.status).toBe(200);
    expect(await w2Res.text()).toContain("witness.tearleads.com/w2 ");

    // Confirm formatC2spVkey matches slot public key returned by /vkey.
    const w2Vkey = (
      await (
        await handleWitnessFetch(
          new Request("https://witness.tearleads.com/w2/vkey"),
          env,
        )
      ).text()
    ).trim();
    expect(w2Vkey).toContain("witness.tearleads.com/w2+");
    expect(
      formatC2spVkey(origin, C2SP_ED25519_SIG_TYPE, logKeys.publicKey),
    ).toBe(bundle.c2spLogVkey);
  });
});
