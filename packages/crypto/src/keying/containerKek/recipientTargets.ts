import { normalizeReferencedPrincipalHead } from "../access/accessEvent";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import type { ReferencedPrincipalHead } from "../principalPolicy/principalPolicyTypes";
import type { ContainerKekRecipientTarget } from "./containerKekTypes";
import { kekArtifact } from "./containerKekWire";

/*
 * Who a container's key is wrapped to is derived and hashed by
 * `@tearleads/core` (`keying/container/kek/recipients.rs`).
 */

/**
 * The id of the key epoch a wrap to a principal targets: the principal, its
 * key epoch, and the state a container cites for it. A wrap is made with
 * this id before any verifier reads it, so it is built here, from the head
 * the core normalized; the core derives the same id where it verifies one.
 */
export function derivePrincipalRecipientKeyEpochId(
  reference: ReferencedPrincipalHead,
): string {
  const normalizedReference = normalizeReferencedPrincipalHead(reference);

  return [
    normalizedReference.principalType,
    normalizedReference.principalId,
    normalizedReference.keyEpoch,
    normalizedReference.stateHash,
  ].join(":");
}

/** The hash a container KEK state commits to as its `keyTargetHash`. */
export async function computeContainerKekRecipientTargetHash(
  targets: readonly ContainerKekRecipientTarget[],
): Promise<string> {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: { case: "recipientTargets", value: kekArtifact(targets) },
  });
  return digestHex(outcome);
}
