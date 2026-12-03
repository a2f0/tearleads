import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { principalMutationJournalFixture } from "../../../../test/helpers/data/principalMutationJournalFixture";
import { PrincipalMutationJournalRepository } from "../../../data/persistence/principalMutationJournalPersistence";
import {
  type AuthoredPrincipalMutation,
  principalMutationJournalScopeId,
} from "../../../data/principals/principalMutationJournal";
import {
  recoverJournaledPrincipalMutation,
  submitJournaledPrincipalMutation,
} from "./principalMutationJournalSession";

test.each(["compound", "group-create", "group-delete"] as const)(
  "a custom transport's wrong receipt kind preserves the %s journal",
  async (kind) => {
    const fixture = await principalMutationJournalFixture();
    const sqlite = await createTestExecSql("journal-wrong-operation");
    const { groupId, request } = fixture.mutation;
    const mutation: AuthoredPrincipalMutation =
      kind === "group-create"
        ? {
            kind,
            groupId,
            request: {
              groupId,
              initialGroupPolicy: request.groupPolicy,
              organizationPolicy: request.organizationPolicy,
            },
          }
        : kind === "group-delete"
          ? {
              kind,
              groupId,
              request: { organizationPolicy: request.organizationPolicy },
            }
          : fixture.mutation;
    const context = {
      ...fixture,
      execSql: sqlite.execSql,
      stillCurrent: () => true,
      // Bypass the HTTP schema boundary to exercise the host callback contract.
      submit: async () => ({
        ok: true as const,
        data:
          kind === "compound"
            ? {
                deleted: true as const,
                groupId,
                organizationId: fixture.scope.organizationId,
                organizationPolicy: fixture.response.organizationPolicy,
              }
            : fixture.response,
      }),
    };
    try {
      await expect(
        submitJournaledPrincipalMutation({ ...context, mutation }),
      ).rejects.toThrow(
        "Principal mutation receipt operation or target differs",
      );
      const scopeId = await principalMutationJournalScopeId(fixture.scope);
      const saved = await new PrincipalMutationJournalRepository(
        sqlite.execSql,
      ).loadPrincipalMutationJournal(scopeId);
      expect(saved).not.toBeNull();
      await expect(recoverJournaledPrincipalMutation(context)).rejects.toThrow(
        "Principal mutation receipt operation or target differs",
      );
      expect(
        await new PrincipalMutationJournalRepository(
          sqlite.execSql,
        ).loadPrincipalMutationJournal(scopeId),
      ).toEqual(saved);
    } finally {
      sqlite.close();
    }
  },
);
