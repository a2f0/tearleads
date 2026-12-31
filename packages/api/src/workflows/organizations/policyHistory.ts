import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  computePrincipalStatePayloadCiphertextHash,
  principalPolicyMatchesReference,
  type ReferencedPrincipalHead,
} from "@tearleads/crypto";
import {
  type OrganizationPolicyHistoryResponse,
  PRINCIPAL_DISPLAY_HISTORY_PAGE_SIZE,
} from "@tearleads/validators/response";
import { loadOrganizationHistoryWindow } from "../../access/read/principalHistory";
import {
  getPrincipalStatesForReferences,
  principalStateReferenceKey,
} from "../../access/read/principalStateStore";
import { principalHistoryHead } from "../principals/history/principalHistoryRecords";
import { runPrincipalHistoryTransaction } from "../principals/history/principalHistoryTransaction";
import { issueProjectionPolicyHistoryGrant } from "../principals/projection/projectionPolicyHistoryGrant";
import { loadPrincipalPolicySelections } from "../principals/reads/principalPolicySelections";
import {
  PrincipalPolicyError,
  toPrincipalStatePayloadResponse,
} from "../principals/shared";
import { requireDirectOrganizationAccess } from "./access";
import { OrganizationManagerError } from "./errors";
import { parseOrganizationAuthorityDescriptor } from "./organizationAuthorityDescriptor";

function reject(message: string): never {
  throw new PrincipalPolicyError(`Organization history: ${message}`, 409);
}

function keepLatestGroupHeads(
  groupHeads: Map<string, ReferencedPrincipalHead>,
  cited: readonly ReferencedPrincipalHead[],
): void {
  for (const group of cited) {
    const previous = groupHeads.get(group.principalId);
    if (!previous || group.version > previous.version)
      groupHeads.set(group.principalId, group);
  }
}

async function verifyWindow(
  executor: DatabaseSession,
  head: ReferencedPrincipalHead,
  rows: Awaited<ReturnType<typeof loadOrganizationHistoryWindow>>,
) {
  const references: ReferencedPrincipalHead[] = [principalHistoryHead(head)];
  const groupHeads = new Map<string, ReferencedPrincipalHead>();
  for (const { state, payload } of rows) {
    if (
      (await computePrincipalStatePayloadCiphertextHash(payload.ciphertext)) !==
      state.payloadCiphertextHash
    )
      reject("directory payload differs from its signed hash");
    const descriptor = parseOrganizationAuthorityDescriptor(payload.ciphertext);
    if (!descriptor || descriptor.organizationId !== head.principalId)
      reject("directory scope is invalid");
    references.push(principalHistoryHead(state), ...descriptor.groupHeads);
    keepLatestGroupHeads(groupHeads, descriptor.groupHeads);
  }
  const policies = await loadPrincipalPolicySelections(executor, references);
  for (const reference of references)
    if (
      !policies.some((policy) =>
        principalPolicyMatchesReference({ policy, reference }),
      )
    )
      reject("signed directory citation lacks verified inclusion");
  return [...groupHeads.values()];
}

function resolveHistoryWindowBounds(
  headVersion: number,
  inputBeforeVersion: number | undefined,
  afterVersion: number | undefined,
): { readonly beforeVersion: number; readonly firstVersion: number } {
  const beforeVersion = inputBeforeVersion ?? headVersion + 1;
  if (
    !Number.isSafeInteger(beforeVersion) ||
    beforeVersion < 2 ||
    beforeVersion > headVersion + 1
  ) {
    throw new OrganizationManagerError(
      "Organization history cursor is invalid",
      400,
    );
  }
  if (
    afterVersion !== undefined &&
    (!Number.isSafeInteger(afterVersion) ||
      afterVersion < 1 ||
      afterVersion >= beforeVersion - 1)
  ) {
    throw new OrganizationManagerError(
      "Organization history cursor is invalid",
      400,
    );
  }
  const defaultFirstVersion = Math.max(
    1,
    beforeVersion - PRINCIPAL_DISPLAY_HISTORY_PAGE_SIZE - 1,
  );
  const firstVersion =
    afterVersion === undefined
      ? defaultFirstVersion
      : Math.max(defaultFirstVersion, afterVersion + 1);
  return { beforeVersion, firstVersion };
}

/** Roster-only, bounded display evidence. Every continuation rechecks access. */
export async function runGetOrganizationPolicyHistoryWorkflow(
  db: ApiDatabase,
  input: {
    organizationId: string;
    requesterUserId: string;
    stateHash: string;
    beforeVersion?: number | undefined;
    afterVersion?: number | undefined;
  },
): Promise<OrganizationPolicyHistoryResponse> {
  return runPrincipalHistoryTransaction(db, async (tx) => {
    await requireDirectOrganizationAccess({
      executor: tx,
      organizationId: input.organizationId,
      userId: input.requesterUserId,
    });
    const target = {
      principalType: "organization" as const,
      principalId: input.organizationId,
      stateHash: input.stateHash,
    };
    const head = (await getPrincipalStatesForReferences([target], tx)).get(
      principalStateReferenceKey(target),
    );
    if (!head)
      throw new OrganizationManagerError(
        "Organization policy history unavailable",
        400,
      );
    const { beforeVersion, firstVersion } = resolveHistoryWindowBounds(
      head.version,
      input.beforeVersion,
      input.afterVersion,
    );
    const rows = await loadOrganizationHistoryWindow(
      tx,
      input.organizationId,
      firstVersion,
      beforeVersion,
    );
    if (rows.length !== beforeVersion - firstVersion)
      reject("directory window is incomplete");
    const groupHeads = await verifyWindow(tx, head, rows);
    const source = (selected: ReferencedPrincipalHead) => ({
      head: principalHistoryHead(selected),
      grant: issueProjectionPolicyHistoryGrant({
        organizationId: input.organizationId,
        objectId: input.organizationId,
        objectKind: "organization",
        userId: input.requesterUserId,
        head: selected,
      }),
    });
    const nextBeforeVersion =
      input.afterVersion !== undefined && firstVersion <= input.afterVersion + 1
        ? null
        : beforeVersion > PRINCIPAL_DISPLAY_HISTORY_PAGE_SIZE + 1
          ? beforeVersion - PRINCIPAL_DISPLAY_HISTORY_PAGE_SIZE
          : null;
    return {
      organizationId: input.organizationId,
      stateHash: input.stateHash,
      beforeVersion,
      nextBeforeVersion,
      evidence: {
        organization: source(head),
        organizationPayloads: rows.map(({ state, payload }) => ({
          reference: principalHistoryHead(state),
          payload: toPrincipalStatePayloadResponse(payload),
        })),
        groups: groupHeads.map(source),
      },
    };
  });
}
