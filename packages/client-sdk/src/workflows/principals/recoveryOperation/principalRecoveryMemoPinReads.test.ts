import { beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  AUTHORITY_RECOVERY_SETUP_TIMEOUT_MS,
  createAuthorityRecoveryFixture,
  signedAuthorityRecoveryHistory,
} from "../../../../test/helpers/data/principalAuthorityRecovery";
import { pinPrincipalPolicyCheckpoint } from "../../../../test/helpers/data/principalPolicyCheckpointPins";
import { principalPolicyHead } from "../../../../test/helpers/data/principalPolicyFixtures";
import { principalPolicyCheckpoints } from "../../../data/sqlite/schema";
import { createExecSql } from "../../../data/sqlite/sqlSchema";
import {
  createPrincipalRecoveryReader,
  type PrincipalRecoveryMemo,
} from "./principalRecoveryMemo";
import {
  adminsMemoValidity,
  directoryMemoValidity,
} from "./principalRecoveryMemoValidity";

let history: Awaited<ReturnType<typeof signedAuthorityRecoveryHistory>>;
beforeAll(async () => {
  history = await signedAuthorityRecoveryHistory();
}, AUTHORITY_RECOVERY_SETUP_TIMEOUT_MS);

/** The fixture with every read of the durable policy pins recorded. */
async function pinReadFixture() {
  const f = await createAuthorityRecoveryFixture(history);
  const pinReads: string[] = [];
  const execSql = createExecSql({
    exec: async ({ sql, bind, rowMode }) => {
      if (
        sql.startsWith("select ") &&
        sql.includes('from "principal_policy_checkpoints"')
      )
        pinReads.push(sql);
      return {
        rows: await f.options.execSql(
          sql,
          bind,
          rowMode ? { rowMode } : undefined,
        ),
      };
    },
  });
  const options = { ...f.options, execSql };
  const memo: PrincipalRecoveryMemo = {
    directories: new Map(),
    admins: new Map(),
  };
  const producer = createPrincipalRecoveryReader(options, memo);
  const directory = await producer.directory([]);
  await producer.admins(principalPolicyHead(history.admin));
  pinReads.length = 0;
  return { ...f, directory, memo, options, pinReads };
}

test("a reused directory or Admins entry validates its pins in one read", async () => {
  const f = await pinReadFixture();
  try {
    const consumer = createPrincipalRecoveryReader(f.options, f.memo);
    const requests = f.requests.length;
    expect(f.directory.descriptor.groupHeads.length).toBeGreaterThan(1);
    await consumer.directory([]);
    // Was one read per named head: the directory's own and every group's.
    expect(f.pinReads).toHaveLength(1);
    f.pinReads.length = 0;
    await consumer.admins(principalPolicyHead(history.admin));
    // Was two: the entry was validated, then validated again to hand it out.
    expect(f.pinReads).toHaveLength(1);
    expect(f.requests).toHaveLength(requests);
    expect(consumer.stillCurrent()).toBe(true);
  } finally {
    f.close();
  }
});

test("pin coverage keeps its head order across one read", async () => {
  const f = await pinReadFixture();
  try {
    const heads = f.directory.descriptor.groupHeads;
    const [first, last] = [heads[0], heads.at(-1)];
    if (!first || !last || first.principalId === last.principalId)
      throw new Error("Expected two group heads");
    const admins = (await [...f.memo.admins.values()][0])?.value;
    if (!admins) throw new Error("Expected a memoized Admins history");
    const validity = directoryMemoValidity(f.options);
    await expect(validity.covers(f.directory)).resolves.toBe(true);
    expect(f.pinReads).toHaveLength(1);

    const pin = (head: typeof first, version: number) =>
      pinPrincipalPolicyCheckpoint(f.db, {
        principalType: head.principalType,
        principalId: head.principalId,
        version,
        stateHash: "f".repeat(64),
        updatedAt: "2026-11-29T00:00:00.000Z",
        organizationId: history.organizationId,
      });
    const movePast = (head: typeof first) => pin(head, head.version + 1);
    const halfWrite = async (head: typeof first) => {
      await pin(head, head.version);
      await f.db
        .update(principalPolicyCheckpoints)
        .set({ stateHash: null })
        .where(eq(principalPolicyCheckpoints.principalId, head.principalId))
        .run();
    };
    // The first uncovered head answers; a half-written pin after it is not
    // interpreted, as when each head was read in turn.
    await movePast(first);
    await halfWrite(last);
    await expect(validity.covers(f.directory)).resolves.toBe(false);
    await expect(
      adminsMemoValidity(f.options, first).covers(admins),
    ).resolves.toBe(false);
    await expect(
      adminsMemoValidity(f.options, last).covers(admins),
    ).rejects.toMatchObject({ code: "invalid_shape" });
    // A half-written pin reached before any uncovered head still fails.
    await halfWrite(first);
    await movePast(last);
    await expect(validity.covers(f.directory)).rejects.toMatchObject({
      code: "invalid_shape",
    });
  } finally {
    f.close();
  }
});

test("a reader does not reuse a directory whose last named head a pin moved past", async () => {
  const f = await pinReadFixture();
  try {
    const last = f.directory.descriptor.groupHeads.at(-1);
    if (!last) throw new Error("Expected a group head");
    await pinPrincipalPolicyCheckpoint(f.db, {
      principalType: last.principalType,
      principalId: last.principalId,
      version: last.version + 1,
      stateHash: "f".repeat(64),
      updatedAt: "2026-11-29T00:00:00.000Z",
      organizationId: history.organizationId,
    });
    const memoized = [...f.memo.directories.values()];
    const requests = f.requests.length;
    const recovered = await createPrincipalRecoveryReader(
      f.options,
      f.memo,
    ).directory([]);
    // The memoized directory is evicted: the reader discovers the directory
    // head again, with one read of the server, and stores what it recovers
    // in the evicted entry's place.
    expect(f.requests.slice(requests)).toEqual([
      { principalId: history.organizationId, afterVersion: 0, count: 32 },
    ]);
    expect(recovered.policy.stateHash).toBe(f.directory.policy.stateHash);
    const stored = [...f.memo.directories.values()];
    expect(stored).toHaveLength(memoized.length);
    expect(stored.some((entry) => memoized.includes(entry))).toBe(false);
  } finally {
    f.close();
  }
});
