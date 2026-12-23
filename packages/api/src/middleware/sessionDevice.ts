import { updateLiveSession } from "./liveSessionUpdate";
import { sessionKey } from "./session";

export type TieSessionToDevice = (input: {
  readonly deviceId: string;
  readonly sessionToken: string;
}) => Promise<boolean>;

/**
 * Records the device that a session has just enrolled, so that the removal of
 * the device ends the session. A session never moves from one device to
 * another.
 */
export const tieSessionToDevice: TieSessionToDevice = ({
  deviceId,
  sessionToken,
}) =>
  updateLiveSession(sessionKey(sessionToken), (session) =>
    session.deviceId ? null : { ...session, deviceId },
  );
