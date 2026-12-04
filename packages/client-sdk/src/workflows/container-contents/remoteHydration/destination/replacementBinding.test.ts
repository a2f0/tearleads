import { expect, test } from "bun:test";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import { sharedReplacementBindingFixture } from "../../../../../test/helpers/workflows/sharedReplacementBinding";
import {
  loadOrganizationFounder,
  rememberOrganizationFounder,
} from "../../../../data/persistence/organizationFounderPersistence";
import { assertPermittedDestinationBinding } from "./replacementBinding";

test("a foreign creator cannot rebind a held container across organizations", async () => {
  const database = createNativeTestExecSql();
  try {
    const { input } = await sharedReplacementBindingFixture(database.execSql);
    await expect(
      assertPermittedDestinationBinding(input),
    ).rejects.toMatchObject({ code: "object_mismatch" });

    // A local-only folder cannot bind to a foreign creator even in the same org.
    await expect(
      assertPermittedDestinationBinding({
        ...input,
        heldBinding: {
          organizationId: input.listed.organizationId,
          metadataDocumentId: null,
        },
      }),
    ).rejects.toMatchObject({ code: "signer_mismatch" });

    // The same creator can rebind its own held container.
    await expect(
      assertPermittedDestinationBinding({
        ...input,
        runtime: {
          ...input.runtime,
          auth: {
            ...input.runtime.auth,
            userId: input.role.createSignerUserId,
          },
        },
      }),
    ).resolves.toBeUndefined();
  } finally {
    database.close();
  }
});

test("organization founder pins stay immutable once recorded", async () => {
  const database = createNativeTestExecSql();
  try {
    const { input, policies } = await sharedReplacementBindingFixture(
      database.execSql,
    );
    const organizationId = input.heldBinding?.organizationId;
    if (!organizationId || !policies[0])
      throw new Error("Expected held organization");
    const founder = await loadOrganizationFounder(
      database.execSql,
      organizationId,
    );
    expect(founder?.userId).toBe(input.role.createSignerUserId);
    await rememberOrganizationFounder({
      execSql: database.execSql,
      organization: policies[0],
    });
    expect(
      await loadOrganizationFounder(database.execSql, organizationId),
    ).toEqual(founder);
  } finally {
    database.close();
  }
});
