import { SELF_CONTACT_DOCUMENT_ID_PREFIX } from "@tearleads/client-sdk";
import type { ContactEntry } from "../../document-types/contact/contactDocumentModel";

export interface EnsureSelfContactInput {
  readonly deferRemoteSync?: boolean | null | undefined;
  readonly encapsulationPublicKey?: string | null | undefined;
  /** When supplied, must be the current signing identity's canonical local id. */
  readonly localId?: string | null | undefined;
  /**
   * The user asked for it just now. Otherwise it is made again with the next
   * engine, and so is not logged if this one is closed first.
   */
  readonly requestedByUser?: boolean | undefined;
  readonly userId?: string | null | undefined;
}

export interface ResolvedSelfContactIdentity {
  readonly documentId: string;
  readonly encapsulationPublicKey: string | null;
  readonly localId: string;
  readonly userId: string | null;
}

export function getSelfContactLocalId(signingFingerprint: string): string {
  return `${SELF_CONTACT_DOCUMENT_ID_PREFIX}${signingFingerprint.trim()}`;
}

export function isCurrentSelfContactLocalId(
  localId: string,
  signingFingerprint: string | null | undefined,
): boolean {
  return Boolean(
    signingFingerprint && localId === getSelfContactLocalId(signingFingerprint),
  );
}

export function isSelfContactCurrent(
  entry: ContactEntry | null,
  identity: ResolvedSelfContactIdentity,
): boolean {
  return (
    entry?.isSelf === true &&
    entry.userId === identity.userId &&
    entry.encapsulationPublicKey === identity.encapsulationPublicKey
  );
}
