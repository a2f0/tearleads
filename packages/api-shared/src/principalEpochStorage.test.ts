import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  expectCheckConstraint,
  makeManifestPrincipalHeadRow,
  makePrincipalStateRow,
  openMigratedPglite,
} from "./migration.testFixtures";
import {
  accessManifestPrincipalHeadProjection,
  principalHistoryProgress,
  principalMemberEnvelopes,
  principalStates,
} from "./schema";

// Exercise the generated PostgreSQL baseline and Drizzle's number mapping.
test("principal key epoch columns round-trip positive safe integers beyond int32", async () => {
  const { client, db: database } = await openMigratedPglite();
  try {
    const principalId = crypto.randomUUID();
    for (const keyEpoch of [16_385, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const row = {
        keyEpoch,
        principalId,
        stateHash: String(keyEpoch),
        version: keyEpoch,
      };
      const [state] = await database
        .insert(principalStates)
        .values(makePrincipalStateRow(row))
        .returning();
      expect(state?.keyEpoch).toBe(keyEpoch);
      const [head] = await database
        .insert(accessManifestPrincipalHeadProjection)
        .values(makeManifestPrincipalHeadRow(row))
        .returning();
      expect(head?.keyEpoch).toBe(keyEpoch);
      const [envelope] = await database
        .insert(principalMemberEnvelopes)
        .values({
          principalType: "group",
          principalId,
          epoch: keyEpoch,
          stateHash: row.stateHash,
          userId: crypto.randomUUID(),
          userDeviceStateHash: "a".repeat(64),
          userKeyEpoch: keyEpoch,
          memberKeyFingerprint: "fixture",
          kemCipherText: "fixture",
          wrappedKey: "fixture",
        })
        .returning();
      expect(envelope?.epoch).toBe(keyEpoch);
      expect(envelope?.userKeyEpoch).toBe(keyEpoch);
      const [progress] = await database
        .insert(principalHistoryProgress)
        .values({
          principalType: "group",
          principalId,
          keyEpoch,
          version: keyEpoch,
          stateHash: row.stateHash,
          verificationKind: "policy",
          protectionId: "fixture",
          inputHash: "fixture",
          keyFingerprint: "fixture",
          progress: "fixture",
        })
        .returning();
      expect(progress?.keyEpoch).toBe(keyEpoch);
    }
    for (const keyEpoch of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
      await expectCheckConstraint(
        database
          .update(principalStates)
          .set({ keyEpoch })
          .where(eq(principalStates.keyEpoch, 16_385))
          .execute(),
        "principal_states_key_epoch_range",
      );
      await expectCheckConstraint(
        database
          .update(accessManifestPrincipalHeadProjection)
          .set({ keyEpoch })
          .where(eq(accessManifestPrincipalHeadProjection.keyEpoch, 16_385))
          .execute(),
        "access_manifest_principal_head_projection_key_epoch_range",
      );
      await expectCheckConstraint(
        database
          .update(principalMemberEnvelopes)
          .set({ epoch: keyEpoch })
          .execute(),
        "principal_member_envelopes_epoch_range",
      );
      await expectCheckConstraint(
        database.update(principalHistoryProgress).set({ keyEpoch }).execute(),
        "principal_history_progress_key_epoch_range",
      );
    }
  } finally {
    await client.close();
  }
});
