import { Database } from "bun:sqlite";
import { createHash, sign as nodeSign } from "node:crypto";
import {
  C2SP_ED25519_SIG_TYPE,
  computeC2spKeyId,
  type deriveEd25519KeyPairFromSeed,
} from "@tearleads/api-shared/c2sp";
import { RFC6962_EMPTY_TREE_HASH_HEX } from "./rfc9162Consistency";
import type { WitnessLogState } from "./witnessStateObject";

export class MockDurableObjectBase {
  protected readonly ctx: unknown;
  protected readonly env: unknown;

  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

export function createMockDurableNamespace(
  StateClass: typeof WitnessLogState,
  env: {
    readonly WITNESS_ALLOWED_LOGS_JSON?: string | undefined;
    readonly WITNESS_SLOTS_JSON?: string | undefined;
  },
) {
  const objects = new Map<string, WitnessLogState>();

  function getOrCreate(name: string): WitnessLogState {
    let instance = objects.get(name);
    if (instance === undefined) {
      const sqlite = new Database(":memory:");
      instance = new StateClass(
        {
          blockConcurrencyWhile: <T>(work: () => Promise<T>) => work(),
          storage: {
            sql: {
              exec: <Row>(
                statement: string,
                ...params: readonly (string | number | null)[]
              ) => {
                const result = sqlite
                  .prepare(statement)
                  .all(...params) as Row[];
                return {
                  [Symbol.iterator]: () => result[Symbol.iterator](),
                  toArray: () => result,
                };
              },
            },
          },
        },
        env,
      );
      objects.set(name, instance);
    }
    return instance;
  }

  return {
    get: (id: { toString(): string }) => {
      const target = getOrCreate(id.toString());
      return {
        cosignCheckpoint: async (
          input: Parameters<WitnessLogState["cosignCheckpoint"]>[0],
        ) => target.cosignCheckpoint(input),
        fetch: async () => new Response("Not implemented", { status: 501 }),
      };
    },
    idFromName: (name: string) => ({ toString: () => name }),
  };
}

export function rfc6962Leaf(
  index: number,
  prefix = "witness-worker-leaf",
): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(Buffer.from([0x00]))
      .update(`${prefix}-${index}`, "utf8")
      .digest(),
  );
}

function rfc6962Node(left: Uint8Array, right: Uint8Array): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(Buffer.from([0x01]))
      .update(left)
      .update(right)
      .digest(),
  );
}

function largestPowerOfTwoLessThan(size: number): number {
  let power = 1;
  while (power * 2 < size) {
    power *= 2;
  }
  return power;
}

export function treeHash(
  leaves: readonly Uint8Array[],
  lo: number,
  hi: number,
  cache?: Map<string, Uint8Array>,
): Uint8Array {
  const count = hi - lo;
  if (count === 0) {
    return new Uint8Array(Buffer.from(RFC6962_EMPTY_TREE_HASH_HEX, "hex"));
  }
  if (count === 1) {
    const leaf = leaves[lo];
    if (leaf === undefined) {
      throw new Error(`missing leaf at ${lo}`);
    }
    return leaf;
  }
  const key = cache === undefined ? undefined : `${lo}:${hi}`;
  if (key !== undefined) {
    const cached = cache?.get(key);
    if (cached !== undefined) {
      return cached;
    }
  }
  const split = largestPowerOfTwoLessThan(count);
  const hash = rfc6962Node(
    treeHash(leaves, lo, lo + split, cache),
    treeHash(leaves, lo + split, hi, cache),
  );
  if (key !== undefined) {
    cache?.set(key, hash);
  }
  return hash;
}

export function consistencyProof(
  leaves: readonly Uint8Array[],
  firstSize: number,
  secondSize: number,
): Uint8Array[] {
  if (firstSize === 0 || firstSize === secondSize) {
    return [];
  }
  let lo = 0;
  let hi = secondSize;
  let prev = firstSize;
  let onlyLeft = true;
  const proof: Uint8Array[] = [];
  while (prev !== hi - lo) {
    const split = largestPowerOfTwoLessThan(hi - lo);
    if (prev <= split) {
      proof.push(treeHash(leaves, lo + split, hi));
      hi = lo + split;
    } else {
      proof.push(treeHash(leaves, lo, lo + split));
      prev -= split;
      lo += split;
      onlyLeft = false;
    }
  }
  if (!onlyLeft) {
    proof.push(treeHash(leaves, lo, hi));
  }
  proof.reverse();
  return proof;
}

export function makeAddCheckpointBody(input: {
  readonly logKeys: ReturnType<typeof deriveEd25519KeyPairFromSeed>;
  readonly oldSize: number;
  readonly origin: string;
  readonly proof: readonly Uint8Array[];
  readonly root: Uint8Array;
  readonly treeSize: number;
}): string {
  const noteBody = `${input.origin}\n${input.treeSize}\n${Buffer.from(input.root).toString("base64")}\n`;
  const keyId = computeC2spKeyId(
    input.origin,
    C2SP_ED25519_SIG_TYPE,
    input.logKeys.publicKey,
  );
  const sig = nodeSign(
    null,
    Buffer.from(noteBody, "utf8"),
    input.logKeys.privateKey,
  );
  const sigEncoded = Buffer.concat([Buffer.from(keyId), sig]).toString(
    "base64",
  );
  const headerLines = [
    `old ${input.oldSize}`,
    ...input.proof.map((node) => Buffer.from(node).toString("base64")),
  ];
  return `${headerLines.join("\n")}\n\n${noteBody}\n\u2014 ${input.origin} ${sigEncoded}\n`;
}
