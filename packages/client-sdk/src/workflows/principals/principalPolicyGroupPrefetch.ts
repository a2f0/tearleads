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
  setConsumerStillCurrent: (fn: (() => boolean) | undefined) => void;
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

function discardPrefetchedEntry(entry: PrefetchedGroupFirstPage): void {
  entry.controller.abort();
  void entry.firstStep.catch(() => undefined);
  void entry.iterator.return?.(undefined);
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

type GetPagesOptions = Parameters<ApiClient["getPrincipalPolicyPages"]>[2];

function canAdoptGroupPrefetch(
  principalType: "group" | "organization",
  options: GetPagesOptions,
): options is GetPagesOptions & { readonly stateHash: string } {
  return (
    principalType === "group" &&
    (options?.afterVersion === undefined || options.afterVersion === 0) &&
    options?.resume === undefined &&
    options?.reportErrors === undefined &&
    typeof options?.stateHash === "string"
  );
}

async function* consumePrefetchedEntry(
  entry: PrefetchedGroupFirstPage,
  principalId: string,
  options: GetPagesOptions & { readonly stateHash: string },
  rawGetPages: ApiClient["getPrincipalPolicyPages"],
): PolicyPageIterator {
  if (options.stillCurrent?.() === false) {
    discardPrefetchedEntry(entry);
    yield* rawGetPages("group", principalId, options);
    return;
  }
  entry.setConsumerStillCurrent(options.stillCurrent);
  const unlinkSignal = linkConsumerSignal(options.signal, entry.controller);
  try {
    const step = await entry.firstStep;
    if (options.stillCurrent?.() === false && step.value?.ok) {
      yield* rawGetPages("group", principalId, options);
      return;
    }
    if (step.done) return;
    yield step.value;
    for await (const page of entry.iterator) {
      if (options.stillCurrent?.() === false && page.ok) {
        yield* rawGetPages("group", principalId, options);
        return;
      }
      yield page;
    }
  } finally {
    unlinkSignal();
    entry.setConsumerStillCurrent(undefined);
    void entry.iterator.return?.(undefined);
  }
}

function startColdGroupPrefetches(
  prefetched: Map<string, PrefetchedGroupFirstPage>,
  rawGetPages: ApiClient["getPrincipalPolicyPages"],
  organizationCurrent: PrincipalPolicyPageCurrent,
  references: readonly ReferencedPrincipalHead[],
  warmerStillCurrent: (() => boolean) | undefined,
): void {
  let signedGroupStateById: Map<string, string>;
  try {
    const descriptor = parseOrganizationAuthorityDescriptor(
      organizationCurrent.currentPayload.ciphertext,
    );
    signedGroupStateById = new Map(
      descriptor.groupHeads.map((head) => [head.principalId, head.stateHash]),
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
    let consumerStillCurrent: (() => boolean) | undefined;
    const iterator = rawGetPages("group", ref.principalId, {
      afterVersion: 0,
      signal: controller.signal,
      stateHash: ref.stateHash,
      stillCurrent: () =>
        warmerStillCurrent?.() !== false && consumerStillCurrent?.() !== false,
    });
    const firstStep = iterator.next();
    void firstStep.catch(() => undefined);
    prefetched.set(key, {
      controller,
      firstStep,
      iterator,
      setConsumerStillCurrent: (fn) => {
        consumerStillCurrent = fn;
      },
    });
  }
}

export function createGroupPagePrefetchController(
  apiClient: Partial<PrincipalPolicyHistoryReader>,
): {
  readonly apiClient: Partial<PrincipalPolicyHistoryReader>;
  readonly cleanup: () => void;
  readonly prefetchVerifiedColdGroups: (
    organizationCurrent: PrincipalPolicyPageCurrent,
    references: readonly ReferencedPrincipalHead[],
    warmerStillCurrent?: () => boolean,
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
      if (canAdoptGroupPrefetch(principalType, options)) {
        const key = groupPrefetchKey(principalId, options.stateHash);
        const entry = prefetched.get(key);
        if (entry) {
          prefetched.delete(key);
          yield* consumePrefetchedEntry(
            entry,
            principalId,
            options,
            rawGetPages,
          );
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
        discardPrefetchedEntry(entry);
      }
      prefetched.clear();
    },
    prefetchVerifiedColdGroups: (
      organizationCurrent,
      references,
      warmerStillCurrent,
    ) =>
      startColdGroupPrefetches(
        prefetched,
        rawGetPages,
        organizationCurrent,
        references,
        warmerStillCurrent,
      ),
  };
}
