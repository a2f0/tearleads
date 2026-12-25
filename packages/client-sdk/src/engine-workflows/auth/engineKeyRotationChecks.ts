import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { createClientQueue } from "../engineClientQueue";
import { resolveRootPublicKeys } from "./engineDeviceIdentityHelpers";
import { lookAtSharedOrganizationKeys } from "./engineDevicesAndTwoFactor";
import { reportGroupKeyRefusals } from "./engineGroupKeyRefusals";
import type {
  KeyRotationCheck,
  KeyRotationOutcome,
} from "./engineKeyRotationMachine";

interface KeyRotationCheckContext {
  readonly client: EngineClient;
  /** Aborts once the host has let go. */
  readonly released: AbortSignal;
  readonly tearleads: Tearleads;
}

/**
 * Runs `work` while `userId` stays signed in and the host is there, with a
 * signal that aborts once that ends. Returns null if it ended, or was over
 * before.
 */
async function whileSignedIn<T>(
  { released, tearleads: { session } }: KeyRotationCheckContext,
  userId: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const ended = new AbortController();
  const signal = AbortSignal.any([ended.signal, released]);
  // The same user can sign in again without a sign-out in between.
  const sameSignIn = session.captureSignIn();
  const endIfChanged = () => {
    // Signing out keeps the user's ID, and a check can start after it.
    if (!session.isAuthenticated || session.userId !== userId || !sameSignIn())
      ended.abort();
  };
  const unsubscribe = session.subscribe(endIfChanged);
  try {
    endIfChanged();
    if (signal.aborted) return null;
    const result = await work(signal);
    // It may rest on what was true before the sign-in changed.
    return signal.aborted ? null : result;
  } catch (error) {
    if (signal.aborted) return null;
    throw error;
  } finally {
    unsubscribe();
  }
}

type KeyLookRun = Awaited<ReturnType<typeof lookAtSharedOrganizationKeys>>;

/** Tells the user which groups keep their keys. The engine tries them again. */
function reportRefusals(
  { client, tearleads }: KeyRotationCheckContext,
  organizationId: string,
  { refusals, status }: KeyLookRun,
): void {
  reportGroupKeyRefusals(client, organizationId, refusals);
  if (status !== "refused") return;
  for (const { groupId, reason } of refusals)
    tearleads.logError(`The key of group ${groupId} was refused`, reason);
}

const enqueueLook = createClientQueue();
const MAX_SHARED_KEY_LOOK_RUNS = 128;

/**
 * Returns the function that checks one shared organization. The engine decides
 * from local state whether a look at the members' keys is due, and sends nothing
 * otherwise. A look at a large organization takes several runs, and whatever
 * else waits for the engine gets its turn between them. The engine remembers one
 * unfinished look, so only one organization is looked at at a time. Once `left`
 * aborts, the look ends and its answer counts for nothing.
 */
export function createSharedKeyRotationChecker(
  context: KeyRotationCheckContext,
): (check: KeyRotationCheck, left: AbortSignal) => Promise<KeyRotationOutcome> {
  const { client, tearleads } = context;
  const look = async (
    organizationId: string,
    userId: string,
    signal: AbortSignal,
  ): Promise<KeyRotationOutcome> => {
    if (!resolveRootPublicKeys(tearleads.identity)) return "skipped";
    for (let attempt = 0; attempt < MAX_SHARED_KEY_LOOK_RUNS; attempt += 1) {
      const run = await lookAtSharedOrganizationKeys(client, tearleads, {
        organizationId,
        signal,
        userId,
      });
      if (signal.aborted) return "interrupted";
      if (run.status === "continue") continue;
      if (run.status === null) return "skipped";
      reportRefusals(context, organizationId, run);
      return "checked";
    }
    tearleads.logError(
      `Shared organization ${organizationId} key look exceeded ${MAX_SHARED_KEY_LOOK_RUNS} runs`,
      new Error("shared organization key look did not finish"),
    );
    return "skipped";
  };
  return async ({ organizationId, userId }, left) => {
    const released = AbortSignal.any([context.released, left]);
    const outcome = await enqueueLook(client, () =>
      whileSignedIn({ ...context, released }, userId, (signal) =>
        look(organizationId, userId, signal),
      ),
    );
    return outcome ?? "interrupted";
  };
}
