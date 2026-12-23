import {
  type SessionTwoFactorStanding,
  sessionTwoFactorStanding,
} from "../validators/session";
import { updateLiveSession } from "./liveSessionUpdate";
import { sessionKey } from "./session";

export type UpdateSessionTwoFactorStanding = (input: {
  readonly sessionToken: string;
  readonly standing: SessionTwoFactorStanding;
}) => Promise<boolean>;

/**
 * Rewrites one live session's two-factor standing and keeps its expiry; false
 * when the session is gone. Turning two-factor on marks the calling session
 * as having passed it.
 */
export const updateSessionTwoFactorStanding: UpdateSessionTwoFactorStanding = ({
  sessionToken,
  standing,
}) =>
  updateLiveSession(sessionKey(sessionToken), (session) => ({
    ...session,
    ...sessionTwoFactorStanding(standing),
  }));
