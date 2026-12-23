import { updateLiveSession } from "./liveSessionUpdate";

export type TieSessionToDevice = (input: {
  readonly deviceId: string;
  readonly sessionToken: string;
}) => Promise<boolean>;

/**
 * Records the device that a session has just enrolled, so that the removal of
 * the device ends the session. A session never moves from one device to
 * another. A concurrent activity write can undo this, but only one that read
 * the session before this request did, and then waited for the commit.
 */
export const tieSessionToDevice: TieSessionToDevice = ({
  deviceId,
  sessionToken,
}) =>
  updateLiveSession(sessionToken, (session) =>
    session.deviceId ? null : { ...session, deviceId },
  );
