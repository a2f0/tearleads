import type {
  DatabaseSession,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { principalMemberEnvelopes } from "@tearleads/api-shared/schema";
import type { ManagedRecipientPrincipalType } from "@tearleads/crypto";
import {
  computePrincipalMemberEnvelopesRoot,
  throwPrincipalPolicyValidationError,
} from "@tearleads/crypto";
import { and, eq } from "drizzle-orm";
import {
  getCurrentPrincipalState,
  listCurrentPrincipalProjectionMembers,
} from "./principalStateReads";
import type {
  StoredPrincipalProjectionMember,
  StoredPrincipalState,
} from "./principalStateRecords";
import {
  loadCurrentUserDeviceHeads,
  loadUserDeviceStatesByHash,
  type StoredUserDeviceStateRef,
  userDeviceStateRefKey,
} from "./userDeviceHeads";

interface StoredPrincipalProjection {
  readonly state: StoredPrincipalState;
  readonly projection: readonly StoredPrincipalProjectionMember[];
}

interface PrincipalMemberRecipient {
  userId: string;
  userDeviceStateHash: string;
  userKeyEpoch: number;
  memberKeyFingerprint: string;
  encapsulationPublicKey: string;
}

interface PrincipalMemberEnvelopeInput {
  userId: string;
  userDeviceStateHash: string;
  userKeyEpoch: number;
  memberKeyFingerprint: string;
  kemCipherText: string;
  wrappedKey: string;
}

interface StoredPrincipalMemberEnvelope extends PrincipalMemberEnvelopeInput {
  principalType: ManagedRecipientPrincipalType;
  principalId: string;
  stateHash: string;
  epoch: number;
  createdAt: Date;
}

interface StorePrincipalMemberEnvelopesInput {
  principalType: ManagedRecipientPrincipalType;
  principalId: string;
  stateHash: string;
  envelopes: PrincipalMemberEnvelopeInput[];
}

/**
 * The members' recipient keys: each member's current user encryption key from
 * their signed `user_device_states` chain.
 */
async function loadUserMemberRecipients(
  userIds: string[],
  executor: DatabaseSession,
): Promise<Map<string, PrincipalMemberRecipient>> {
  const heads = await loadCurrentUserDeviceHeads(executor, userIds);
  const recipientsByUserId = new Map<string, PrincipalMemberRecipient>();
  for (const head of heads.values()) {
    recipientsByUserId.set(head.userId, {
      userId: head.userId,
      userDeviceStateHash: head.stateHash,
      userKeyEpoch: head.keyEpoch,
      memberKeyFingerprint: head.userEncryptionKeyFingerprint,
      encapsulationPublicKey: head.userEncryptionPublicKey,
    });
  }
  return recipientsByUserId;
}

async function loadCurrentPrincipalMemberRecipientsForState(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  executor: DatabaseSession,
  stored?: StoredPrincipalProjection,
): Promise<{
  stateHash: string;
  epoch: number;
  recipients: PrincipalMemberRecipient[];
}> {
  const currentState = await getCurrentPrincipalState(
    principalType,
    principalId,
    executor,
  );

  if (!currentState) {
    throwPrincipalPolicyValidationError(
      "missing_state",
      `Missing current principal state for ${principalType}:${principalId}`,
    );
  }

  const currentProjection =
    stored &&
    stored.state.principalType === principalType &&
    stored.state.principalId === principalId &&
    stored.state.stateHash === currentState.stateHash
      ? stored.projection
      : await listCurrentPrincipalProjectionMembers(
          principalType,
          principalId,
          executor,
        );
  // Every projected member is a user, so this is one lookup rather than a
  // split over member kinds followed by a nested principal-epoch-key fetch.
  const userRecipientsById = await loadUserMemberRecipients(
    currentProjection.map((member) => member.userId),
    executor,
  );

  const recipients: PrincipalMemberRecipient[] = [];
  for (const member of currentProjection) {
    const recipient = userRecipientsById.get(member.userId);
    if (!recipient) {
      throwPrincipalPolicyValidationError(
        "state_conflict",
        `Missing user recipient key for principal state member ${member.userId}`,
      );
    }
    recipients.push(recipient);
  }

  return {
    stateHash: currentState.stateHash,
    epoch: currentState.keyEpoch,
    recipients,
  };
}

export async function listPrincipalMemberEnvelopesForState(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  executor: DatabaseSession,
): Promise<StoredPrincipalMemberEnvelope[]> {
  const rows = await executor
    .select({
      principalType: principalMemberEnvelopes.principalType,
      principalId: principalMemberEnvelopes.principalId,
      stateHash: principalMemberEnvelopes.stateHash,
      epoch: principalMemberEnvelopes.epoch,
      userId: principalMemberEnvelopes.userId,
      userDeviceStateHash: principalMemberEnvelopes.userDeviceStateHash,
      userKeyEpoch: principalMemberEnvelopes.userKeyEpoch,
      memberKeyFingerprint: principalMemberEnvelopes.memberKeyFingerprint,
      kemCipherText: principalMemberEnvelopes.kemCipherText,
      wrappedKey: principalMemberEnvelopes.wrappedKey,
      createdAt: principalMemberEnvelopes.createdAt,
    })
    .from(principalMemberEnvelopes)
    .where(
      and(
        eq(principalMemberEnvelopes.principalType, principalType),
        eq(principalMemberEnvelopes.principalId, principalId),
        eq(principalMemberEnvelopes.stateHash, stateHash),
      ),
    )
    .orderBy(principalMemberEnvelopes.userId);

  return rows;
}

export async function listCurrentPrincipalMemberRecipients(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  executor: DatabaseSession,
): Promise<PrincipalMemberRecipient[]> {
  const { recipients } = await loadCurrentPrincipalMemberRecipientsForState(
    principalType,
    principalId,
    executor,
  );
  return recipients;
}

export async function listCurrentPrincipalMemberEnvelopes(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  executor: DatabaseSession,
): Promise<StoredPrincipalMemberEnvelope[]> {
  const currentState = await getCurrentPrincipalState(
    principalType,
    principalId,
    executor,
  );
  if (!currentState) return [];
  return listPrincipalMemberEnvelopesForState(
    principalType,
    principalId,
    currentState.stateHash,
    executor,
  );
}

function isCarriedOverEnvelope(
  envelope: PrincipalMemberEnvelopeInput,
  carried: PrincipalMemberEnvelopeInput | undefined,
): boolean {
  return (
    carried?.userId === envelope.userId &&
    carried.userDeviceStateHash === envelope.userDeviceStateHash &&
    carried.userKeyEpoch === envelope.userKeyEpoch &&
    carried.memberKeyFingerprint === envelope.memberKeyFingerprint &&
    carried.kemCipherText === envelope.kemCipherText &&
    carried.wrappedKey === envelope.wrappedKey
  );
}

function buildPrincipalMemberEnvelopeRows(input: {
  readonly carriedOverEnvelopes?:
    | ReadonlyMap<string, PrincipalMemberEnvelopeInput>
    | undefined;
  readonly citedUserStates: ReadonlyMap<string, StoredUserDeviceStateRef>;
  readonly envelopes: PrincipalMemberEnvelopeInput[];
  readonly epoch: number;
  readonly principalId: string;
  readonly principalType: ManagedRecipientPrincipalType;
  readonly recipients: PrincipalMemberRecipient[];
  readonly stateHash: string;
}): Array<Omit<StoredPrincipalMemberEnvelope, "createdAt">> {
  const expectedRecipients = new Map(
    input.recipients.map((recipient) => [recipient.userId, recipient]),
  );
  if (input.envelopes.length !== expectedRecipients.size) {
    throwPrincipalPolicyValidationError(
      "state_conflict",
      "Principal member envelopes must match the current direct member set",
    );
  }

  const rows = input.envelopes.map((envelope) => {
    const recipientKey = envelope.userId;
    const expectedRecipient = expectedRecipients.get(recipientKey);
    if (!expectedRecipient) {
      throwPrincipalPolicyValidationError(
        "state_conflict",
        `Principal member envelope targets unknown member ${recipientKey}`,
      );
    }
    const citedState =
      expectedRecipient.userDeviceStateHash === envelope.userDeviceStateHash
        ? {
            keyEpoch: expectedRecipient.userKeyEpoch,
            stateHash: expectedRecipient.userDeviceStateHash,
            userEncryptionKeyFingerprint:
              expectedRecipient.memberKeyFingerprint,
            userEncryptionPublicKey: expectedRecipient.encapsulationPublicKey,
            userId: expectedRecipient.userId,
            version: 0,
          }
        : input.citedUserStates.get(
            userDeviceStateRefKey(
              envelope.userId,
              envelope.userDeviceStateHash,
            ),
          );
    const carried = isCarriedOverEnvelope(
      envelope,
      input.carriedOverEnvelopes?.get(recipientKey),
    );
    if (
      !citedState ||
      citedState.keyEpoch !== envelope.userKeyEpoch ||
      citedState.userEncryptionKeyFingerprint !==
        envelope.memberKeyFingerprint ||
      (!carried &&
        (expectedRecipient.userKeyEpoch !== envelope.userKeyEpoch ||
          expectedRecipient.memberKeyFingerprint !==
            envelope.memberKeyFingerprint))
    ) {
      throwPrincipalPolicyValidationError(
        "state_conflict",
        `Principal member envelope fingerprint mismatch for ${recipientKey}`,
      );
    }
    if (
      envelope.kemCipherText.length === 0 ||
      envelope.wrappedKey.length === 0
    ) {
      throwPrincipalPolicyValidationError(
        "invalid_artifact",
        `Principal member envelope is missing wrapped material for ${recipientKey}`,
      );
    }
    expectedRecipients.delete(recipientKey);
    return {
      principalType: input.principalType,
      principalId: input.principalId,
      stateHash: input.stateHash,
      epoch: input.epoch,
      ...envelope,
    };
  });

  if (expectedRecipients.size > 0) {
    throwPrincipalPolicyValidationError(
      "state_conflict",
      "Principal member envelopes must cover the current direct member set",
    );
  }
  return rows;
}

async function insertAndVerifyPrincipalMemberEnvelopeRows(input: {
  readonly executor: DatabaseTransaction;
  readonly expectedCount: number;
  readonly principalId: string;
  readonly principalType: ManagedRecipientPrincipalType;
  readonly rows: Array<Omit<StoredPrincipalMemberEnvelope, "createdAt">>;
  readonly stateHash: string;
  readonly submittedRoot: string;
}): Promise<StoredPrincipalMemberEnvelope[]> {
  if (input.rows.length > 0) {
    await input.executor
      .insert(principalMemberEnvelopes)
      .values(input.rows)
      .onConflictDoNothing({
        target: [
          principalMemberEnvelopes.principalType,
          principalMemberEnvelopes.principalId,
          principalMemberEnvelopes.stateHash,
          principalMemberEnvelopes.userId,
        ],
      });
  }
  const persisted = await listPrincipalMemberEnvelopesForState(
    input.principalType,
    input.principalId,
    input.stateHash,
    input.executor,
  );
  if (
    persisted.length !== input.expectedCount ||
    (await computePrincipalMemberEnvelopesRoot(persisted)) !==
      input.submittedRoot
  ) {
    throwPrincipalPolicyValidationError(
      "state_conflict",
      "Principal member envelope conflict",
    );
  }
  return persisted;
}

async function loadNonHeadCitedUserStates(
  executor: DatabaseTransaction,
  recipients: readonly PrincipalMemberRecipient[],
  envelopes: StorePrincipalMemberEnvelopesInput["envelopes"],
): Promise<Map<string, StoredUserDeviceStateRef>> {
  const recipientsByUserId = new Map(
    recipients.map((recipient) => [recipient.userId, recipient]),
  );
  const nonHeadCitations = envelopes
    .filter((envelope) => {
      const expected = recipientsByUserId.get(envelope.userId);
      return (
        !expected ||
        expected.userDeviceStateHash !== envelope.userDeviceStateHash
      );
    })
    .map((envelope) => ({
      stateHash: envelope.userDeviceStateHash,
      userId: envelope.userId,
    }));
  return nonHeadCitations.length > 0
    ? loadUserDeviceStatesByHash(executor, nonHeadCitations)
    : new Map<string, StoredUserDeviceStateRef>();
}

async function loadCarriedOverIfStale(
  recipients: readonly PrincipalMemberRecipient[],
  envelopes: readonly PrincipalMemberEnvelopeInput[],
  loadCarriedOverEnvelopes:
    | (() => Promise<ReadonlyMap<string, PrincipalMemberEnvelopeInput>>)
    | undefined,
): Promise<ReadonlyMap<string, PrincipalMemberEnvelopeInput> | undefined> {
  if (!loadCarriedOverEnvelopes) return undefined;
  const recipientsByUserId = new Map(
    recipients.map((recipient) => [recipient.userId, recipient]),
  );
  const needsCheck = envelopes.some((envelope) => {
    const expected = recipientsByUserId.get(envelope.userId);
    return (
      expected !== undefined &&
      (expected.userKeyEpoch !== envelope.userKeyEpoch ||
        expected.memberKeyFingerprint !== envelope.memberKeyFingerprint)
    );
  });
  return needsCheck ? loadCarriedOverEnvelopes() : undefined;
}

export async function replaceCurrentPrincipalMemberEnvelopesInTransaction(
  input: StorePrincipalMemberEnvelopesInput,
  executor: DatabaseTransaction,
  storedProjection?: StoredPrincipalProjection,
  loadCarriedOverEnvelopes?: () => Promise<
    ReadonlyMap<string, PrincipalMemberEnvelopeInput>
  >,
): Promise<StoredPrincipalMemberEnvelope[]> {
  const currentState = await getCurrentPrincipalState(
    input.principalType,
    input.principalId,
    executor,
  );
  if (!currentState) {
    throwPrincipalPolicyValidationError(
      "missing_state",
      `Missing current principal state for ${input.principalType}:${input.principalId}`,
    );
  }

  if (currentState.stateHash !== input.stateHash) {
    throwPrincipalPolicyValidationError(
      "state_conflict",
      "Principal member envelopes must target the current state",
    );
  }

  const submittedRoot = await computePrincipalMemberEnvelopesRoot(
    input.envelopes,
  );
  if (submittedRoot !== currentState.memberEnvelopesRoot) {
    throwPrincipalPolicyValidationError(
      "invalid_artifact",
      "Principal member envelopes do not match the signed state root",
    );
  }

  const stored = await listPrincipalMemberEnvelopesForState(
    input.principalType,
    input.principalId,
    input.stateHash,
    executor,
  );
  if (stored.length > 0) {
    if ((await computePrincipalMemberEnvelopesRoot(stored)) !== submittedRoot) {
      throwPrincipalPolicyValidationError(
        "state_conflict",
        "Principal member envelope conflict",
      );
    }
    return stored;
  }

  const { stateHash, epoch, recipients } =
    await loadCurrentPrincipalMemberRecipientsForState(
      input.principalType,
      input.principalId,
      executor,
      storedProjection,
    );
  const citedUserStates = await loadNonHeadCitedUserStates(
    executor,
    recipients,
    input.envelopes,
  );
  const carriedOverEnvelopes = await loadCarriedOverIfStale(
    recipients,
    input.envelopes,
    loadCarriedOverEnvelopes,
  );
  const rows = buildPrincipalMemberEnvelopeRows({
    carriedOverEnvelopes,
    citedUserStates,
    envelopes: input.envelopes,
    epoch,
    principalId: input.principalId,
    principalType: input.principalType,
    recipients,
    stateHash,
  });
  return insertAndVerifyPrincipalMemberEnvelopeRows({
    executor,
    expectedCount: input.envelopes.length,
    principalId: input.principalId,
    principalType: input.principalType,
    rows,
    stateHash,
    submittedRoot,
  });
}
