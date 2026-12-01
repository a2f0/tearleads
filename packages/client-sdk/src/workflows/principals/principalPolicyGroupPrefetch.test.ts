import { expect, test } from "bun:test";
import type { RequestResult } from "@tearleads/api-client";
import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  PrincipalPolicyPageCurrent,
  PrincipalPolicyPageResponse,
} from "@tearleads/validators/response";
import {
  AUTHORITY_RECOVERY_SETUP_TIMEOUT_MS,
  createAuthorityRecoveryFixture,
  signedAuthorityRecoveryHistory,
} from "../../../test/helpers/data/principalAuthorityRecovery";
import { principalPolicyHead } from "../../../test/helpers/data/principalPolicyFixtures";
import { encodeOrganizationAuthorityDescriptor } from "../../data/principalContracts/organizationAuthorityDescriptor";
import {
  createGroupPagePrefetchController,
  isOrganizationPolicyColdInSqlite,
} from "./principalPolicyGroupPrefetch";
import { PrincipalPolicyService } from "./principalPolicyService";

function makeGroupHead(
  principalId: string,
  stateHash: string,
): ReferencedPrincipalHead & { readonly principalType: "group" } {
  return {
    keyEpoch: 1,
    keyFingerprint: `fp-${principalId}`,
    principalId,
    principalType: "group",
    stateHash,
    version: 1,
  };
}

function makeOrgCurrent(
  organizationId: string,
  adminHead: ReferencedPrincipalHead & { readonly principalType: "group" },
  memberHead: ReferencedPrincipalHead & { readonly principalType: "group" },
): PrincipalPolicyPageCurrent {
  return {
    currentPayload: {
      ciphertext: encodeOrganizationAuthorityDescriptor({
        adminGroupId: adminHead.principalId,
        groupHeads: [adminHead, memberHead],
        memberGroupId: memberHead.principalId,
        organizationId,
        version: 2,
      }),
      nonce: "bm9uY2U=",
    },
    head: {
      keyEpoch: 1,
      keyFingerprint: "fp-org",
      principalId: organizationId,
      principalType: "organization",
      stateHash: "state-org-1",
      version: 1,
    },
  } as unknown as PrincipalPolicyPageCurrent;
}

test("isOrganizationPolicyColdInSqlite detects empty DB and transitions to warm on stored bundle, prefix, or stage", async () => {
  const { close, execSql } = await createTestExecSql("org-policy-cold-check");
  try {
    expect(await isOrganizationPolicyColdInSqlite(execSql, "org-1")).toBe(true);

    await execSql(
      `INSERT INTO principal_policy_bundles (
        principal_type, principal_id, state_hash, is_current,
        identity_bundle_format, current_state_json, current_payload_json,
        current_projection_json, current_grants_json,
        current_member_envelopes_json, previous_states_json, updated_at
      ) VALUES ('organization', 'org-1', 'h1', 1, 1, '{}', '{}', '{}', '[]', '[]', '[]', '2026-01-01T00:00:00.000Z')`,
    );
    expect(await isOrganizationPolicyColdInSqlite(execSql, "org-1")).toBe(
      false,
    );
    expect(await isOrganizationPolicyColdInSqlite(execSql, "org-2")).toBe(true);

    await execSql(
      `INSERT INTO principal_history_prefixes (
        scope_id, organization_id, version, identity_bundle_format,
        head_json, current_json, progress, root_hash
      ) VALUES ('group:g2', 'org-2', 1, 1, '{}', '{}', '{}', NULL)`,
    );
    expect(await isOrganizationPolicyColdInSqlite(execSql, "org-2")).toBe(
      false,
    );
    expect(await isOrganizationPolicyColdInSqlite(execSql, "org-3")).toBe(true);

    await execSql(
      `INSERT INTO principal_history_stages (
        id, organization_id, scope_id, identity_bundle_format, current_json,
        after_version, complete, touched_at, progress, root_hash
      ) VALUES ('stage-3', 'org-3', 'group:g3', 1, '{}', 0, 0, 1, '{}', NULL)`,
    );
    expect(await isOrganizationPolicyColdInSqlite(execSql, "org-3")).toBe(
      false,
    );
  } finally {
    await close();
  }
});

test("createGroupPagePrefetchController matches signed stateHash, falls back on mismatch or unsigned group, and cleans up unused iterators", async () => {
  const adminHead = makeGroupHead("group-admin", "hash-admin-1");
  const memberHead = makeGroupHead("group-member", "hash-member-1");
  const unsignedHead = makeGroupHead("group-unsigned", "hash-unsigned-1");
  const orgCurrent = makeOrgCurrent("org-1", adminHead, memberHead);

  const startedCalls: string[] = [];
  const returnedCalls: string[] = [];

  const controller = createGroupPagePrefetchController({
    getPrincipalPolicyPages: async function* (
      principalType,
      principalId,
      options,
    ) {
      const callKey = `${principalType}:${principalId}:${options?.stateHash ?? "none"}`;
      startedCalls.push(callKey);
      let completed = false;
      try {
        yield {
          data: { entries: [{ version: 1 }], hasMore: true },
          ok: true,
          status: 200,
        } as unknown as RequestResult<PrincipalPolicyPageResponse>;
        yield {
          data: { entries: [{ version: 2 }], hasMore: false },
          ok: true,
          status: 200,
        } as unknown as RequestResult<PrincipalPolicyPageResponse>;
        completed = true;
      } finally {
        if (!completed) {
          returnedCalls.push(callKey);
        }
      }
    },
  });

  controller.prefetchVerifiedColdGroups(orgCurrent, [
    adminHead,
    memberHead,
    unsignedHead,
  ]);
  expect(startedCalls).toEqual([
    "group:group-admin:hash-admin-1",
    "group:group-member:hash-member-1",
  ]);

  const getPages = controller.apiClient.getPrincipalPolicyPages;
  if (!getPages) throw new Error("Expected wrapped getPrincipalPolicyPages");

  // Mismatched stateHash falls back without consuming the prefetched iterator.
  const mismatchedPages: Array<RequestResult<PrincipalPolicyPageResponse>> = [];
  for await (const page of getPages("group", "group-admin", {
    stateHash: "hash-admin-other",
  })) {
    mismatchedPages.push(page);
  }
  expect(mismatchedPages).toHaveLength(2);
  expect(startedCalls).toContain("group:group-admin:hash-admin-other");

  // Matching stateHash consumes the prefetched iterator (both pages) with no duplicate start.
  const matchedPages: Array<RequestResult<PrincipalPolicyPageResponse>> = [];
  for await (const page of getPages("group", "group-admin", {
    stateHash: "hash-admin-1",
  })) {
    matchedPages.push(page);
  }
  expect(matchedPages).toHaveLength(2);
  expect(
    startedCalls.filter((call) => call === "group:group-admin:hash-admin-1"),
  ).toHaveLength(1);

  // Unsigned group falls back cleanly.
  const unsignedPages: Array<RequestResult<PrincipalPolicyPageResponse>> = [];
  for await (const page of getPages("group", "group-unsigned", {
    stateHash: "hash-unsigned-1",
  })) {
    unsignedPages.push(page);
  }
  expect(unsignedPages).toHaveLength(2);

  // Cleanup returns the unused group-member prefetched iterator.
  controller.cleanup();
  await Promise.resolve();
  expect(returnedCalls).toContain("group:group-member:hash-member-1");

  // Consumer signal aborts the adopted prefetched request's signal.
  let adoptedSignal: AbortSignal | undefined;
  const abortableController = createGroupPagePrefetchController({
    getPrincipalPolicyPages: async function* (_type, _id, options) {
      adoptedSignal = options?.signal;
      await new Promise<void>((_, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      });
    },
  });
  abortableController.prefetchVerifiedColdGroups(orgCurrent, [adminHead]);
  const consumerAbort = new AbortController();
  const adoptPages = abortableController.apiClient.getPrincipalPolicyPages;
  if (!adoptPages) throw new Error("Expected wrapped getPrincipalPolicyPages");
  const iterator = adoptPages("group", "group-admin", {
    signal: consumerAbort.signal,
    stateHash: "hash-admin-1",
  });
  const pendingNext = iterator.next();
  consumerAbort.abort();
  await expect(pendingNext).rejects.toThrow("aborted");
  expect(adoptedSignal?.aborted).toBe(true);

  // Retired consumer (`stillCurrent: () => false`) discards prefetched entry and delegates to rawGetPages.
  let rawRetiredSeen = false;
  const retiredController = createGroupPagePrefetchController({
    getPrincipalPolicyPages: async function* (_type, _id, options) {
      if (options?.stillCurrent?.() === false) {
        rawRetiredSeen = true;
        yield {
          code: "request_aborted",
          kind: "cancelled",
          message: "retired",
          method: "GET",
          ok: false,
          path: "/principals/group/group-admin/policy",
          report: () => undefined,
          status: null,
          statusText: "",
        } as unknown as RequestResult<PrincipalPolicyPageResponse>;
        return;
      }
      yield {
        data: { entries: [{ version: 1 }], hasMore: false },
        ok: true,
        status: 200,
      } as unknown as RequestResult<PrincipalPolicyPageResponse>;
    },
  });
  retiredController.prefetchVerifiedColdGroups(orgCurrent, [adminHead]);
  const retiredGetPages = retiredController.apiClient.getPrincipalPolicyPages;
  if (!retiredGetPages)
    throw new Error("Expected wrapped getPrincipalPolicyPages");
  const retiredResults: Array<RequestResult<PrincipalPolicyPageResponse>> = [];
  for await (const page of retiredGetPages("group", "group-admin", {
    stateHash: "hash-admin-1",
    stillCurrent: () => false,
  })) {
    retiredResults.push(page);
  }
  expect(rawRetiredSeen).toBe(true);
  expect(retiredResults).toHaveLength(1);
  expect(retiredResults[0]?.ok).toBe(false);
});

test(
  "PrincipalPolicyService warmer resolves organization before groups and prefetches signed cold group pages in parallel",
  async () => {
    const history = await signedAuthorityRecoveryHistory();
    const f = await createAuthorityRecoveryFixture(history);
    const pageStarts: string[] = [];
    const rawGetPages = f.apiClient.getPrincipalPolicyPages;
    if (!rawGetPages) throw new Error("Expected getPrincipalPolicyPages");
    const baseGetPages = rawGetPages.bind(f.apiClient);

    const service = new PrincipalPolicyService({
      apiClient: {
        ...f.apiClient,
        getPrincipalPolicyPages: async function* (
          principalType,
          principalId,
          options,
        ) {
          pageStarts.push(
            `${principalType}:${principalId}:${options?.stateHash ?? "none"}`,
          );
          yield* baseGetPages(principalType, principalId, options);
        },
      },
      infra: { execSql: f.options.execSql },
      resolveTrustedUserIdentity: f.options.resolveTrustedUserIdentity,
      state: { online: true },
      util: {
        log: () => undefined,
        reportSecurityIncident: async () => undefined,
      },
      withPrincipalHistoryProtection: (operation) =>
        operation({
          protection: f.options.protection,
          stillCurrent: () => true,
        }),
    });

    const orgRef = principalPolicyHead(history.directory);
    const adminRef = principalPolicyHead(history.admin);
    const groupRef = principalPolicyHead(history.group);

    const warmer = service.createWarmer({ preferLocalCurrent: true });
    // Pass groups ahead of organization: warmer reorders organization first and
    // starts both group page-1 iterators using their signed stateHashes.
    await warmer({
      organizationId: history.organizationId,
      references: [groupRef, adminRef, orgRef],
      stillCurrent: () => true,
    });

    expect(pageStarts[0]).toStartWith(
      `organization:${history.organizationId}:`,
    );
    expect(pageStarts.slice(1)).toEqual([
      `group:${groupRef.principalId}:${groupRef.stateHash}`,
      `group:${adminRef.principalId}:${adminRef.stateHash}`,
    ]);
    expect(
      await isOrganizationPolicyColdInSqlite(
        f.options.execSql,
        history.organizationId,
      ),
    ).toBe(false);
  },
  AUTHORITY_RECOVERY_SETUP_TIMEOUT_MS,
);
