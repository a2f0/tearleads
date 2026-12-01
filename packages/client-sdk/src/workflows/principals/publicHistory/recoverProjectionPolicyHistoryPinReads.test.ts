import { beforeAll, expect, test } from "bun:test";
import { signedAuthorityRecoveryHistory } from "../../../../test/helpers/data/principalAuthorityRecovery";
import { pinPrincipalPolicyCheckpoint } from "../../../../test/helpers/data/principalPolicyCheckpointPins";
import { principalPolicyHead } from "../../../../test/helpers/data/principalPolicyFixtures";
import { createPublicProjectionHistoryFixture } from "../../../../test/helpers/data/publicProjectionHistory";
import { principalPolicyCheckpoints } from "../../../data/sqlite/schema/principalPolicySchema";
import { createExecSql } from "../../../data/sqlite/sqlSchema";
import { recoverProjectionPolicyHistory } from "./recoverProjectionPolicyHistory";

let history: Awaited<ReturnType<typeof signedAuthorityRecoveryHistory>>;
beforeAll(async () => {
  history = await signedAuthorityRecoveryHistory();
}, 30_000);

/**
 * The fixture with each durable pin read recorded by whether it names the
 * organization, and a hook that runs before every read.
 */
async function pinReadFixture() {
  const f = await createPublicProjectionHistoryFixture(history);
  const pinReads: ("organization" | "group")[] = [];
  const hooks: { beforePinRead?: () => Promise<void> } = {};
  const execSql = createExecSql({
    exec: async ({ sql, bind, rowMode }) => {
      if (
        sql.startsWith("select ") &&
        sql.includes('from "principal_policy_checkpoints"')
      ) {
        await hooks.beforePinRead?.();
        pinReads.push(
          Array.isArray(bind) && bind.includes(history.organizationId)
            ? "organization"
            : "group",
        );
      }
      return {
        rows: await f.options.execSql(
          sql,
          bind,
          rowMode ? { rowMode } : undefined,
        ),
      };
    },
  });
  return { ...f, hooks, options: { ...f.options, execSql }, pinReads };
}

test("the directory bindings reuse the organization's first selection", async () => {
  const f = await pinReadFixture();
  try {
    const cold = await recoverProjectionPolicyHistory(f.options);
    f.pinReads.length = 0;
    f.requests.length = 0;
    const warm = await recoverProjectionPolicyHistory(f.options);
    expect(warm.map((policy) => policy.stateHash)).toEqual(
      cold.map((policy) => policy.stateHash),
    );
    expect(f.requests).toEqual([]);
    // The organization's pin is read for its recovery's selection and again
    // for the selection that is returned. A third read, for a selection made
    // only to name the directory bindings, is gone.
    expect(f.pinReads.filter((read) => read === "organization")).toHaveLength(
      2,
    );
    expect(f.pinReads[0]).toBe("organization");
  } finally {
    f.close();
  }
});

test("the returned organization selection still meets a pin that moved after the bindings", async () => {
  const f = await pinReadFixture();
  try {
    await recoverProjectionPolicyHistory(f.options);
    f.pinReads.length = 0;
    const pin = {
      principalType: "organization" as const,
      principalId: history.organizationId,
      version: 16,
      stateHash: "0".repeat(64),
      updatedAt: history.directory.currentState.createdAt,
    };
    // A conflicting organization pin lands once the bindings are named: at
    // the first group pin read, which only the Admins recovery can issue.
    f.hooks.beforePinRead = async () => {
      if (f.pinReads.length !== 1) return;
      await pinPrincipalPolicyCheckpoint(f.db, pin);
    };
    await expect(
      recoverProjectionPolicyHistory(f.options),
    ).rejects.toMatchObject({ code: "stale_predecessor" });
    expect(f.pinReads[0]).toBe("organization");
    expect(f.pinReads[1]).toBe("group");
    expect(await f.db.select().from(principalPolicyCheckpoints)).toEqual([
      { ...pin, organizationId: history.organizationId },
    ]);
  } finally {
    f.close();
  }
});

test("two non-admin groups sharing Admins recover concurrently and replay Admins external authority once", async () => {
  const f = await createPublicProjectionHistoryFixture(
    history,
    history.memberPolicy,
  );
  try {
    const recovered = await recoverProjectionPolicyHistory({
      ...f.options,
      evidence: {
        ...f.options.evidence,
        groups: [
          f.source(history.admin),
          f.source(history.memberPolicy),
          f.source(history.group),
        ],
      },
      references: [
        principalPolicyHead(history.memberPolicy),
        principalPolicyHead(history.group),
      ],
    });
    expect(recovered.map((policy) => policy.principalId)).toContain(
      history.memberPolicy.currentState.principalId,
    );
    expect(recovered.map((policy) => policy.principalId)).toContain(
      history.group.currentState.principalId,
    );
  } finally {
    f.close();
  }
});
