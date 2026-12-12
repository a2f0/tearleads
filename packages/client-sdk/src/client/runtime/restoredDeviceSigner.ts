import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import {
  enrolledInstallDeviceKey,
  type InstallDeviceKeyHolder,
} from "../session/installDevice";
import type { Session } from "../session/sessionTypes";
import type { Database } from "./database";

/**
 * A session the host restored was opened by no key this client holds, so it
 * has no device key to sign with. An install that holds the root signing key
 * signs with that. One that does not (it was paired, or recovered with the
 * recovery phrase) has only its device key, and with neither it could read
 * but sign nothing until its next sign-in. So its restored session is given
 * the device key of the install's stored enrollment: the API takes an
 * artifact from any active device of the session's user, whichever key opened
 * the session, and refuses one from a device the chain no longer holds.
 *
 * Only an `enrolled` row of the user this install binds the root key to is
 * used, and only while the session, identity, and database it was read for
 * are still current. Sign-in is untouched: it asks the server with the
 * device key and fails closed.
 */
export function createRestoredDeviceSigner(input: {
  /** The user this install's trust store binds a root signing key to. */
  readonly boundUserId: (rootFingerprint: string) => Promise<string | null>;
  readonly database: Pick<Database, "execSql" | "id" | "status">;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => Pick<
    Identity,
    "signingFingerprint" | "signingKeyPair"
  >;
  readonly identityTrustDomain: string | null;
  readonly logError: (message: string, cause?: unknown) => void;
  readonly session: () => Pick<
    Session,
    "authToken" | "isAuthenticated" | "userId"
  >;
}): { dispose(): void; restore(): void } {
  // The session, identity, and database last looked up, so a session whose
  // install is not enrolled is read once rather than on every change. Any
  // change that leaves nothing to restore forgets it: the same session met
  // again later (after a switch to another identity and back) lost its key
  // on the way, and is looked up again.
  let lookedUp: string | null = null;
  // The client stays usable after a dispose, so a dispose only outdates the
  // lookups in flight: none of them may give the holder it emptied a key.
  let generation = 0;
  return {
    dispose() {
      generation += 1;
      lookedUp = null;
    },
    restore() {
      const {
        authToken,
        isAuthenticated,
        userId: sessionUserId,
      } = input.session();
      const identity = input.getIdentity();
      const rootFingerprint = identity.signingFingerprint;
      const { database, identityTrustDomain } = input;
      const execSql = database.execSql;
      if (
        !isAuthenticated ||
        !authToken ||
        !sessionUserId ||
        !rootFingerprint ||
        identity.signingKeyPair ||
        database.status !== "ready" ||
        !execSql ||
        !identityTrustDomain ||
        input.deviceKeys.for({ authToken, rootFingerprint })
      ) {
        lookedUp = null;
        return;
      }
      const lookup = JSON.stringify([
        database.id,
        rootFingerprint,
        sessionUserId,
        authToken,
      ]);
      if (lookedUp === lookup) return;
      lookedUp = lookup;
      const started = generation;
      const isCurrent = () => {
        const session = input.session();
        const current = input.getIdentity();
        return (
          generation === started &&
          session.isAuthenticated &&
          session.authToken === authToken &&
          session.userId === sessionUserId &&
          current.signingFingerprint === rootFingerprint &&
          !current.signingKeyPair &&
          isSameReadyDatabase(database, execSql)
        );
      };
      void (async () => {
        const userId = await input.boundUserId(rootFingerprint);
        if (!userId || userId !== sessionUserId) return;
        const enrollment = await loadUserDeviceEnrollment(execSql, {
          identityTrustDomain,
          userId,
        });
        if (enrollment?.status !== "enrolled") return;
        const key = await enrolledInstallDeviceKey(enrollment);
        if (isCurrent()) {
          input.deviceKeys.adoptForRestoredSession(key, {
            authToken,
            rootFingerprint,
          });
        }
      })().catch((error: unknown) => {
        // Not looked up after all: the next change asks again.
        if (lookedUp === lookup) lookedUp = null;
        input.logError("Device signer unavailable for restored session", error);
      });
    },
  };
}
