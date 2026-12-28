import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { principalPolicyMutationAcknowledgements } from "@tearleads/api-shared/schema";
import {
  isKeyingCanonicalJson,
  type ReferencedPrincipalHead,
  serializeKeyingCanonicalJson,
} from "@tearleads/crypto";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  type ContainerMutationResponse,
  isContainerMutationResponse,
} from "@tearleads/validators/response";
import { and, asc, eq } from "drizzle-orm";
import { readProjectionAccessEvent } from "../../keyingProjectionRecords";
import { canonicalJsonEquals } from "../../utils/canonicalJson";
import { sha256Hex } from "../../utils/sha256";
import { PrincipalPolicyError } from "./shared";

export type PrincipalPolicyAcknowledgementEntry =
  | {
      readonly kind: "inline";
      readonly request: ContainerMutationRequest;
      readonly response: ContainerMutationResponse;
    }
  | {
      readonly containerId: string;
      readonly kind: "staged";
      readonly manifestHash: string;
      readonly response: ContainerMutationResponse;
    };

/**
 * The stored commitment to an acknowledged request: SHA-256 over its
 * canonical JSON, domain-separated. Null for a request that is not canonical
 * JSON, which no acknowledgement can match.
 */
function mutationAcknowledgementRequestSha256(
  request: ContainerMutationRequest,
): string | null {
  if (!isKeyingCanonicalJson(request)) return null;
  return sha256Hex(
    `tearleads.principal-policy-mutation-acknowledgement-request.v1\0${serializeKeyingCanonicalJson(
      request,
    )}`,
  );
}

/**
 * Domain-separated commitment for a staged carried rekey promoted from
 * `stageId`. Binding `totalStagedCount` ensures deleting any staged
 * acknowledgement row breaks replay validation on every remaining staged row.
 */
function mutationAcknowledgementStagedRequestSha256(input: {
  readonly containerId: string;
  readonly manifestHash: string;
  readonly stageId: string;
  readonly totalStagedCount: number;
}): string {
  return sha256Hex(
    `tearleads.principal-policy-mutation-acknowledgement-staged.v1\0${input.stageId}\0${input.totalStagedCount}\0${input.containerId}\0${input.manifestHash}`,
  );
}

function requestEvent(request: ContainerMutationRequest) {
  return readProjectionAccessEvent(
    request.event,
    "Principal container rematerialization event",
    (message) => new PrincipalPolicyError(message, 400),
  );
}

function parseStoredAcknowledgementResponse(
  responseJson: string,
  containerId: string,
  manifestHash: string,
): ContainerMutationResponse {
  let storedResponse: unknown;
  try {
    storedResponse = JSON.parse(responseJson);
  } catch {
    throw new PrincipalPolicyError(
      "Stored principal policy container acknowledgement is invalid",
      409,
    );
  }
  if (
    !isContainerMutationResponse(storedResponse) ||
    storedResponse.containerId !== containerId ||
    storedResponse.manifestHead.manifestHash !== manifestHash
  ) {
    throw new PrincipalPolicyError(
      "Principal policy container replay does not match its committed acknowledgement",
      409,
    );
  }
  return storedResponse;
}

interface StoredAcknowledgementRow {
  readonly batchIndex: number;
  readonly containerId: string;
  readonly manifestHash: string;
  readonly requestSha256: string;
  readonly responseJson: string;
}

function replayIncompleteError(): PrincipalPolicyError {
  return new PrincipalPolicyError(
    "Principal policy container replay batch is incomplete",
    409,
  );
}

function replayMismatchError(): PrincipalPolicyError {
  return new PrincipalPolicyError(
    "Principal policy container replay does not match its committed acknowledgement",
    409,
  );
}

function matchInlineOnlyReplayRows(
  rows: readonly StoredAcknowledgementRow[],
  requests: readonly ContainerMutationRequest[],
): ContainerMutationResponse[] {
  if (rows.length !== requests.length) {
    throw replayIncompleteError();
  }
  return rows.map((row, index) => {
    const request = requests[index];
    if (!request) {
      throw replayIncompleteError();
    }
    const storedResponse = parseStoredAcknowledgementResponse(
      row.responseJson,
      row.containerId,
      row.manifestHash,
    );
    const event = requestEvent(request);
    if (
      row.batchIndex !== index ||
      event.objectKind !== "container" ||
      event.objectId !== row.containerId ||
      request.expectedManifestHash !== row.manifestHash ||
      mutationAcknowledgementRequestSha256(request) !== row.requestSha256
    ) {
      throw replayMismatchError();
    }
    return storedResponse;
  });
}

function indexInlineRequestsByContainerId(
  requests: readonly ContainerMutationRequest[],
): Map<string, ContainerMutationRequest> {
  const byContainerId = new Map<string, ContainerMutationRequest>();
  for (const request of requests) {
    const event = requestEvent(request);
    if (event.objectKind !== "container" || byContainerId.has(event.objectId)) {
      throw replayMismatchError();
    }
    byContainerId.set(event.objectId, request);
  }
  return byContainerId;
}

function matchInterleavedStagedReplayRows(input: {
  readonly requests: readonly ContainerMutationRequest[];
  readonly rows: readonly StoredAcknowledgementRow[];
  readonly stageId: string;
}): ContainerMutationResponse[] {
  const { requests, rows, stageId } = input;
  const totalStagedCount = rows.length - requests.length;
  if (totalStagedCount <= 0) {
    throw replayIncompleteError();
  }
  const inlineByContainerId = indexInlineRequestsByContainerId(requests);
  const matchedInlineIds = new Set<string>();
  const responses: ContainerMutationResponse[] = [];
  let stagedCount = 0;
  for (const [index, row] of rows.entries()) {
    if (row.batchIndex !== index) {
      throw replayMismatchError();
    }
    const storedResponse = parseStoredAcknowledgementResponse(
      row.responseJson,
      row.containerId,
      row.manifestHash,
    );
    const inlineRequest = inlineByContainerId.get(row.containerId);
    if (inlineRequest !== undefined) {
      if (
        matchedInlineIds.has(row.containerId) ||
        inlineRequest.expectedManifestHash !== row.manifestHash ||
        mutationAcknowledgementRequestSha256(inlineRequest) !==
          row.requestSha256
      ) {
        throw replayMismatchError();
      }
      matchedInlineIds.add(row.containerId);
      responses.push(storedResponse);
      continue;
    }
    const expectedStagedSha = mutationAcknowledgementStagedRequestSha256({
      containerId: row.containerId,
      manifestHash: row.manifestHash,
      stageId,
      totalStagedCount,
    });
    if (row.requestSha256 !== expectedStagedSha) {
      throw replayMismatchError();
    }
    stagedCount += 1;
    responses.push(storedResponse);
  }
  if (
    matchedInlineIds.size !== requests.length ||
    stagedCount !== totalStagedCount
  ) {
    throw replayIncompleteError();
  }
  return responses;
}

export async function loadExactReplayMutationResponses(input: {
  readonly carriedRekeyStageId?: string | undefined;
  readonly executor: DatabaseTransaction;
  readonly nextHead: ReferencedPrincipalHead;
  readonly requests: readonly ContainerMutationRequest[];
}): Promise<ContainerMutationResponse[]> {
  const rows = await input.executor
    .select({
      batchIndex: principalPolicyMutationAcknowledgements.batchIndex,
      containerId: principalPolicyMutationAcknowledgements.containerId,
      manifestHash: principalPolicyMutationAcknowledgements.manifestHash,
      requestSha256: principalPolicyMutationAcknowledgements.requestSha256,
      responseJson: principalPolicyMutationAcknowledgements.responseJson,
    })
    .from(principalPolicyMutationAcknowledgements)
    .where(
      and(
        eq(
          principalPolicyMutationAcknowledgements.principalType,
          input.nextHead.principalType,
        ),
        eq(
          principalPolicyMutationAcknowledgements.principalId,
          input.nextHead.principalId,
        ),
        eq(
          principalPolicyMutationAcknowledgements.stateHash,
          input.nextHead.stateHash,
        ),
      ),
    )
    .orderBy(asc(principalPolicyMutationAcknowledgements.batchIndex));

  if (input.carriedRekeyStageId === undefined) {
    return matchInlineOnlyReplayRows(rows, input.requests);
  }
  return matchInterleavedStagedReplayRows({
    requests: input.requests,
    rows,
    stageId: input.carriedRekeyStageId,
  });
}

export async function storeMutationAcknowledgements(input: {
  readonly executor: DatabaseTransaction;
  readonly nextHead: ReferencedPrincipalHead;
  readonly requests: readonly ContainerMutationRequest[];
  readonly responses: readonly ContainerMutationResponse[];
}): Promise<void> {
  if (input.requests.length !== input.responses.length) {
    throw new Error("Principal policy container acknowledgement is incomplete");
  }
  if (input.requests.length === 0) {
    return;
  }
  const entries: PrincipalPolicyAcknowledgementEntry[] = input.requests.map(
    (request, index) => {
      const response = input.responses[index];
      if (!response) {
        throw new Error(
          "Principal policy container acknowledgement is incomplete",
        );
      }
      return { kind: "inline", request, response };
    },
  );
  await storeInterleavedMutationAcknowledgements({
    entries,
    executor: input.executor,
    inlineRequests: input.requests,
    nextHead: input.nextHead,
  });
}

export async function storeInterleavedMutationAcknowledgements(input: {
  readonly carriedRekeyStageId?: string | undefined;
  readonly entries: readonly PrincipalPolicyAcknowledgementEntry[];
  readonly executor: DatabaseTransaction;
  readonly inlineRequests: readonly ContainerMutationRequest[];
  readonly nextHead: ReferencedPrincipalHead;
}): Promise<void> {
  if (input.entries.length === 0) {
    return;
  }
  const totalStagedCount = input.entries.filter(
    (entry) => entry.kind === "staged",
  ).length;
  if (totalStagedCount > 0 && input.carriedRekeyStageId === undefined) {
    throw new Error("Staged container acknowledgement requires stageId");
  }

  await input.executor
    .insert(principalPolicyMutationAcknowledgements)
    .values(
      input.entries.map((entry, batchIndex) => {
        if (entry.kind === "inline") {
          const event = requestEvent(entry.request);
          if (event.objectKind !== "container") {
            throw new Error(
              "Principal policy container acknowledgement is invalid",
            );
          }
          const requestSha256 = mutationAcknowledgementRequestSha256(
            entry.request,
          );
          if (requestSha256 === null) {
            throw new PrincipalPolicyError(
              "Principal policy container replay does not match its committed acknowledgement",
              409,
            );
          }
          return {
            batchIndex,
            containerId: event.objectId,
            manifestHash: entry.request.expectedManifestHash,
            principalId: input.nextHead.principalId,
            principalType: input.nextHead.principalType,
            requestSha256,
            responseJson: JSON.stringify(entry.response),
            stateHash: input.nextHead.stateHash,
          };
        }
        return {
          batchIndex,
          containerId: entry.containerId,
          manifestHash: entry.manifestHash,
          principalId: input.nextHead.principalId,
          principalType: input.nextHead.principalType,
          requestSha256: mutationAcknowledgementStagedRequestSha256({
            containerId: entry.containerId,
            manifestHash: entry.manifestHash,
            stageId: input.carriedRekeyStageId ?? "",
            totalStagedCount,
          }),
          responseJson: JSON.stringify(entry.response),
          stateHash: input.nextHead.stateHash,
        };
      }),
    )
    .onConflictDoNothing({
      target: [
        principalPolicyMutationAcknowledgements.principalType,
        principalPolicyMutationAcknowledgements.principalId,
        principalPolicyMutationAcknowledgements.stateHash,
        principalPolicyMutationAcknowledgements.batchIndex,
      ],
    });
  const storedResponses = await loadExactReplayMutationResponses({
    carriedRekeyStageId: input.carriedRekeyStageId,
    executor: input.executor,
    nextHead: input.nextHead,
    requests: input.inlineRequests,
  });
  if (
    !canonicalJsonEquals(
      storedResponses,
      input.entries.map((entry) => entry.response),
    )
  ) {
    throw new PrincipalPolicyError(
      "Principal policy container acknowledgement conflicts with stored state",
      409,
    );
  }
}
