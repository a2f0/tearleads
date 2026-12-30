import type { z } from "zod";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  loosePlainObject,
  safeNonNegativeIntegerSchema,
  sha256HexStringSchema,
} from "../schema";
import { PRINCIPAL_POLICY_HISTORY_PAGE_LIMIT } from "../util/principalHistoryWire";
import { ReferencedPrincipalStateResponseSchema } from "./principalReference";
import {
  PrincipalContainerGrantResponseSchema,
  PrincipalPolicyStateChainEntryResponseSchema,
  PrincipalProjectionMemberResponseSchema,
  type PrincipalStateResponse,
  PrincipalStateResponseSchema,
} from "./principalSnapshot";
import { TransparencyProofEnvelopeSchema } from "./transparencyProofEnvelope";

/** A server read scope and transport pin, never client verification evidence. */
export const PrincipalPolicyHistorySourceResponseSchema = loosePlainObject({
  head: ReferencedPrincipalStateResponseSchema,
  grant: boundedNonEmptyStringSchema(4096),
  previousStateHash: sha256HexStringSchema.nullable().optional(),
});

export type PrincipalPolicyHistorySourceResponse = z.infer<
  typeof PrincipalPolicyHistorySourceResponseSchema
>;

/**
 * Public signed authorization only; contains no payloads or key envelopes.
 * `currentState` is null exactly when the request's `knownStateHash` named
 * this head: the client supplies its own signed copy and verifies it as it
 * would a served one.
 */
export const PrincipalPolicySnapshotPageResponseSchema = loosePlainObject({
  currentGrants: arraySchema(PrincipalContainerGrantResponseSchema),
  currentProjection: arraySchema(PrincipalProjectionMemberResponseSchema),
  currentState: PrincipalStateResponseSchema.nullable(),
  previousStates: arraySchema(
    PrincipalPolicyStateChainEntryResponseSchema,
    PRINCIPAL_POLICY_HISTORY_PAGE_LIMIT,
  ),
  historyPage: loosePlainObject({
    afterVersion: safeNonNegativeIntegerSchema,
    nextAfterVersion: safeNonNegativeIntegerSchema.nullable(),
  }),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

export type PrincipalPolicySnapshotPageResponse = z.infer<
  typeof PrincipalPolicySnapshotPageResponseSchema
>;

/** A public page with its current state, served or held by the client. */
export type PrincipalPolicySnapshotPage = Omit<
  PrincipalPolicySnapshotPageResponse,
  "currentState"
> & { currentState: PrincipalStateResponse };

export function isPrincipalPolicySnapshotPageResponse(
  value: unknown,
): value is PrincipalPolicySnapshotPageResponse {
  return PrincipalPolicySnapshotPageResponseSchema.safeParse(value).success;
}

export function isPrincipalPolicySnapshotPage(
  value: unknown,
): value is PrincipalPolicySnapshotPage {
  return (
    isPrincipalPolicySnapshotPageResponse(value) && value.currentState !== null
  );
}
