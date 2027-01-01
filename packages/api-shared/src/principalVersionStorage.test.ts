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
  principalStates,
} from "./schema";

// Exercise the generated PostgreSQL baseline and Drizzle's number mapping.
test("principal version columns round-trip positive safe integers beyond int32", async () => {
  const { client, db: database } = await openMigratedPglite();
  try {
    const principalId = crypto.randomUUID();
    for (const version of [16_385, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const row = {
        keyEpoch: 1,
        principalId,
        stateHash: String(version),
        version,
      };
      const [state] = await database
        .insert(principalStates)
        .values(makePrincipalStateRow(row))
        .returning();
      expect(state?.version).toBe(version);
      const [head] = await database
        .insert(accessManifestPrincipalHeadProjection)
        .values(makeManifestPrincipalHeadRow(row))
        .returning();
      expect(head?.version).toBe(version);
    }
    for (const version of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
      await expectCheckConstraint(
        database
          .update(principalStates)
          .set({ version })
          .where(eq(principalStates.version, 16_385))
          .execute(),
        "principal_states_version_range",
      );
      await expectCheckConstraint(
        database
          .update(accessManifestPrincipalHeadProjection)
          .set({ version })
          .where(eq(accessManifestPrincipalHeadProjection.version, 16_385))
          .execute(),
        "access_manifest_principal_head_projection_version_range",
      );
    }
  } finally {
    await client.close();
  }
});
