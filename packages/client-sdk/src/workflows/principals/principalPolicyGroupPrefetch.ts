import type { ApiClient } from "@tearleads/api-client";
import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import type { PrincipalPolicyPageCurrent } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import { parseOrganizationAuthorityDescriptor } from "../../data/principalContracts/organizationAuthorityDescriptor";
import {
  principalHistoryEvidenceTables,
  principalHistoryPrefixes,
} from "../../data/sqlite/schema/principalHistoryEvidenceSchema";
import {
  principalHistoryStages,
  principalHistoryStageTables,
} from "../../data/sqlite/schema/principalHistoryStageSchema";
import {
  principalPolicyBundles,
  principalPolicyTables,
} from "../../data/sqlite/schema/principalPolicySchema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../data/sqlite/sqlSchema";
import type { PrincipalPolicyHistoryReader } from "./principalPolicyHistoryReader";

type PolicyPageIterator = ReturnType<ApiClient["getPrincipalPolicyPages"]>;
type FirstPageStep = Awaited<ReturnType<PolicyPageIterator["next"]>>;

interface PrefetchedGroupFirstPage {
  readonly controller: AbortController;
  readonly firstStep: Promise<FirstPageStep>;
  readonly iterator: PolicyPageIterator;
}

function linkConsumerSignal(
  consumerSignal: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!consumerSignal) return () => undefined;
  if (consumerSignal.aborted) {
    controller.abort(consumerSignal.reason);
    return () => undefined;
  }
  const onAbort = () => controller.abort(consumerSignal.reason);
  consumerSignal.addEventListener("abort", onAbort, { once: true });
  return () => consumerSignal.removeEventListener("abort", onAbort);
}

function groupPrefetchKey(principalId: string, stateHash: string): string {
  return `${principalId}:${stateHash}`;
}

export async function isOrganizationPolicyColdInSqlite(
  execSql: ExecSql,
  organizationId: string,
): Promise<boolean> {
  await ensureSqlTables(execSql, [
    ...principalPolicyTables,
    ...principalHistoryEvidenceTables,
    ...principalHistoryStageTables,
  ]);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const existing = await unionAll(
    db
      .select({ present: principalHistoryPrefixes.organizationId })
      .from(principalHistoryPrefixes)
      .where(eq(principalHistoryPrefixes.organizationId, organizationId)),
    db
      .select({ present: principalHistoryStages.organizationId })
      .from(principalHistoryStages)
      .where(eq(principalHistoryStages.organizationId, organizationId)),
    db
      .select({ present: principalPolicyBundles.principalId })
      .from(principalPolicyBundles)
      .where(
        and(
          eq(principalPolicyBundles.principalType, "organization"),
          eq(principalPolicyBundles.principalId, organizationId),
        ),
      ),
  ).limit(1);
  return existing.length === 0;
}

export function createGroupPagePrefetchController(
  apiClient: Partial<PrincipalPolicyHistoryReader>,
): {
  readonly apiClient: Partial<PrincipalPolicyHistoryReader>;
  readonly cleanup: () => void;
  readonly prefetchVerifiedColdGroups: (
    organizationCurrent: PrincipalPolicyPageCurrent,
    references: readonly ReferencedPrincipalHead[],
  ) => void;
} {
  const rawGetPages = apiClient.getPrincipalPolicyPages?.bind(apiClient);
  if (!rawGetPages) {
    return {
      apiClient,
      cleanup: () => undefined,
      prefetchVerifiedColdGroups: () => undefined,
    };
  }

  const prefetched = new Map<string, PrefetchedGroupFirstPage>();

  const wrappedGetPages: ApiClient["getPrincipalPolicyPages"] =
    async function* (principalType, principalId, options) {
      if (
        principalType === "group" &&
        (options?.afterVersion === undefined || options.afterVersion === 0) &&
        options?.resume === undefined &&
        typeof options?.stateHash === "string"
      ) {
        const key = groupPrefetchKey(principalId, options.stateHash);
        const entry = prefetched.get(key);
        if (entry) {
          prefetched.delete(key);
          const unlinkSignal = linkConsumerSignal(
            options.signal,
            entry.controller,
          );
          try {
            const step = await entry.firstStep;
            if (!step.done) {
              yield step.value;
              yield* entry.iterator;
            }
          } finally {
            unlinkSignal();
            void entry.iterator.return?.(undefined);
          }
          return;
        }
      }
      yield* rawGetPages(principalType, principalId, options);
    };

  return {
    apiClient: {
      ...apiClient,
      getPrincipalPolicyPages: wrappedGetPages,
    },
    cleanup: () => {
      for (const entry of prefetched.values()) {
        entry.controller.abort();
        void entry.firstStep.catch(() => undefined);
        void entry.iterator.return?.(undefined);
      }
      prefetched.clear();
    },
    prefetchVerifiedColdGroups: (organizationCurrent, references) => {
      let signedGroupStateById: Map<string, string>;
      try {
        const descriptor = parseOrganizationAuthorityDescriptor(
          organizationCurrent.currentPayload.ciphertext,
        );
        signedGroupStateById = new Map(
          descriptor.groupHeads.map((head) => [
            head.principalId,
            head.stateHash,
          ]),
        );
      } catch {
        return;
      }
      for (const ref of references) {
        if (ref.principalType !== "group") continue;
        const signedStateHash = signedGroupStateById.get(ref.principalId);
        if (!signedStateHash || signedStateHash !== ref.stateHash) continue;
        const key = groupPrefetchKey(ref.principalId, ref.stateHash);
        if (prefetched.has(key)) continue;
        const controller = new AbortController();
        const iterator = rawGetPages("group", ref.principalId, {
          afterVersion: 0,
          signal: controller.signal,
          stateHash: ref.stateHash,
        });
        const firstStep = iterator.next();
        void firstStep.catch(() => undefined);
        prefetched.set(key, { controller, firstStep, iterator });
      }
    },
  };
}
