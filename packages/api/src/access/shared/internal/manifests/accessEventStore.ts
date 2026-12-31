import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { accessEvents } from "@tearleads/api-shared/schema";
import {
  KeyingVerificationError,
  type VerifiedAccessEvent,
} from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { canonicalJsonEquals } from "../../../../utils/canonicalJson";
import { assertCanonicalStoredUuid } from "../canonicalStoredUuid";
import { selectOneOrThrow } from "../selectOneOrThrow";
import { accessEventDependencyHashes } from "./accessManifestJson";

/** The stored event row, and whether this statement inserted it. */
export async function insertAccessEvent(
  verifiedEvent: VerifiedAccessEvent,
  executor: DatabaseSession,
): Promise<{
  readonly inserted: boolean;
  readonly row: typeof accessEvents.$inferSelect;
}> {
  const event = verifiedEvent.event;
  for (const field of ["objectId", "organizationId", "signerUserId"] as const) {
    assertCanonicalStoredUuid(event[field], `Access event ${field}`);
  }

  const [inserted] = await executor
    .insert(accessEvents)
    .values({
      version: event.version,
      eventId: event.eventId,
      eventType: event.eventType,
      objectKind: event.objectKind,
      objectId: event.objectId,
      organizationId: event.organizationId,
      previousManifestHash: event.previousManifestHash,
      dependencyManifestHashes: accessEventDependencyHashes(verifiedEvent),
      bodyHash: event.bodyHash,
      body: verifiedEvent.body,
      eventHash: verifiedEvent.eventHash,
      signerUserId: event.signerUserId,
      signerDeviceId: event.signerDeviceId,
      signerKeyFingerprint: event.signerKeyFingerprint,
      signature: event.signature,
      signedAt: new Date(event.signedAt),
    })
    .onConflictDoNothing({ target: accessEvents.eventHash })
    .returning();

  // Compare the representation readers will reconstruct, including on first
  // insertion. Verification before storage cannot authenticate normalized data.
  // A fresh insert's RETURNING row is that stored representation; only an
  // existing event is read back.
  return {
    inserted: inserted !== undefined,
    row: await ensureStoredAccessEventMatches(
      verifiedEvent,
      executor,
      inserted,
    ),
  };
}

async function ensureStoredAccessEventMatches(
  verifiedEvent: VerifiedAccessEvent,
  executor: DatabaseSession,
  inserted: typeof accessEvents.$inferSelect | undefined,
): Promise<typeof accessEvents.$inferSelect> {
  const storedEvent =
    inserted ??
    (await selectOneOrThrow(
      executor
        .select()
        .from(accessEvents)
        .where(eq(accessEvents.eventHash, verifiedEvent.eventHash))
        .limit(1),
      "Failed to load stored access event",
    ));

  const event = verifiedEvent.event;
  if (
    storedEvent.version !== event.version ||
    storedEvent.eventId !== event.eventId ||
    storedEvent.eventType !== event.eventType ||
    storedEvent.objectKind !== event.objectKind ||
    storedEvent.objectId !== event.objectId ||
    storedEvent.organizationId !== event.organizationId ||
    storedEvent.previousManifestHash !== event.previousManifestHash ||
    !canonicalJsonEquals(
      storedEvent.dependencyManifestHashes,
      accessEventDependencyHashes(verifiedEvent),
    ) ||
    storedEvent.bodyHash !== event.bodyHash ||
    !canonicalJsonEquals(storedEvent.body, verifiedEvent.body) ||
    storedEvent.signerUserId !== event.signerUserId ||
    storedEvent.signerDeviceId !== event.signerDeviceId ||
    storedEvent.signerKeyFingerprint !== event.signerKeyFingerprint ||
    storedEvent.signature !== event.signature ||
    storedEvent.signedAt.toISOString() !== event.signedAt
  ) {
    throw new KeyingVerificationError(
      "invalid_shape",
      "Stored access event does not preserve the verified event verbatim",
    );
  }
  return storedEvent;
}
