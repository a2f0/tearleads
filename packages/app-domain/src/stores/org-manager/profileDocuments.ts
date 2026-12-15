import type { DocumentStoreRelinkInput } from "@tearleads/client-sdk";

export function getRosterProfileDisplayName(fields: {
  firstName?: string | null | undefined;
  lastName?: string | null | undefined;
  nickname?: string | null | undefined;
}): string | null {
  const nickname = fields.nickname?.trim() ?? "";
  if (nickname.length > 0) {
    return nickname;
  }

  const firstName = fields.firstName?.trim() ?? "";
  const lastName = fields.lastName?.trim() ?? "";
  const fullName = `${firstName} ${lastName}`.trim();
  return fullName.length > 0 ? fullName : null;
}

export function getRosterProfileDocumentRelinkInput(input: {
  localId: string;
  profileContainerId: string;
  profileDocumentId: string;
}): DocumentStoreRelinkInput {
  return {
    accessEpoch: 1,
    containerId: input.profileContainerId,
    documentId: input.profileDocumentId,
    localId: input.localId,
  };
}

/** Names an operator may seed into a roster profile when creating it. */
export interface RosterProfileNames {
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
  readonly nickname?: string | undefined;
}
