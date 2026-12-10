import {
  KeyingVerificationError,
  type UserDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { type DeviceChainReadInput, Unavailable } from "./deviceChainRead";

/** The head of a user's chain as a server reports it, without its links. */
export interface ServedChainHead {
  readonly stateHash: string;
  readonly userId: string;
  readonly version: number;
}

/**
 * Where a served head stands against the state this install last verified:
 * `unchanged` when it is that state, `moved` when the chain has states past
 * it, which only reading and verifying them settles.
 *
 * A head behind the checkpoint is a rollback and another state at the
 * checkpoint's version is a fork, exactly as
 * `assertUserDeviceChainExtendsCheckpoint` refuses them on a chain read in
 * full. A head for another user proves nothing either way, so it reads as
 * `moved` and the full read decides.
 */
export function compareServedChainHead(
  checkpoint: UserDeviceStateCheckpoint,
  served: {
    readonly head: ServedChainHead | null;
    /** Links served after the checkpoint's version, when a page was read. */
    readonly linkCount: number;
  },
): "moved" | "unchanged" {
  const { head } = served;
  if (!head) {
    // A chain this install has verified cannot have vanished.
    throw new KeyingVerificationError(
      "rollback",
      "The server no longer serves this user's device chain",
    );
  }
  if (head.userId !== checkpoint.userId) return "moved";
  if (head.version < checkpoint.version) {
    throw new KeyingVerificationError(
      "rollback",
      "user device chain is older than the local checkpoint",
    );
  }
  if (head.version > checkpoint.version) return "moved";
  if (head.stateHash !== checkpoint.stateHash || served.linkCount > 0) {
    throw new KeyingVerificationError(
      "equivocation",
      "user device chain conflicts with the local checkpoint",
    );
  }
  return "unchanged";
}

/**
 * Asks the server for what follows the state this install last verified. An
 * unchanged chain answers with its head and no links, so an enrolled install
 * confirms its enrollment without downloading the chain it already verified.
 */
export async function probeChainHead(
  input: DeviceChainReadInput,
  checkpoint: UserDeviceStateCheckpoint,
): Promise<"moved" | "unchanged"> {
  const page = await input.api.getUserDeviceChainResult(
    input.userId,
    checkpoint.version,
    input.request,
  );
  if (!page.ok) throw new Unavailable(page.message);
  if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
  if (!page.data.head && page.data.links.length > 0) {
    // As for a chain read in full: a page that contradicts itself is no
    // statement about the chain.
    throw new Unavailable("the served device chain has links and no head");
  }
  return compareServedChainHead(checkpoint, {
    head: page.data.head,
    linkCount: page.data.links.length,
  });
}
