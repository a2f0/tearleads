import {
  type SessionTwoFactorStanding,
  sessionTwoFactorStanding,
} from "../validators/session";
import { updateLiveSession } from "./liveSessionUpdate";

export type UpdateSessionTwoFactorStanding = (input: {
  readonly sessionToken: string;
  readonly standing: SessionTwoFactorStanding;
}) => Promise<boolean>;

/**
 * Rewrites one live session's two-factor standing and keeps its expiry; false
 * when the session is gone. Turning two-factor on marks the calling session
 * as having passed it. A concurrent activity write can restore the earlier,
 * unverified standing; that only refuses more. The session is then refused,
 * and the device signs in again with a code unless it remembers one.
 */
export const updateSessionTwoFactorStanding: UpdateSessionTwoFactorStanding = ({
  sessionToken,
  standing,
}) =>
  updateLiveSession(sessionToken, (session) => ({
    ...session,
    ...sessionTwoFactorStanding(standing),
  }));
