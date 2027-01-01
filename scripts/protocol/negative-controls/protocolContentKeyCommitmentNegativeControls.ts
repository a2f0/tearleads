import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTENT_KEY_COMMITMENT_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/ContentKeyCommitment",
    `
    content-key-commitment-reader-unchecked | ReaderChecksCommitment=FALSE | VerdictsAreCanonical | A reader that judges under whatever key it holds voids an honest update the committed key accepts (#3194).
    content-key-commitment-aead-failure-holds | VoidOnAeadFailure=FALSE | liveness:DeviceEventuallyJudges | An AES-GCM failure under the committed key that fails the pass holds every reader for good (#3194).
    content-key-commitment-server-unchecked | ServerChecksCommitment=FALSE | EpochCommitmentUniform | An API that stores an update committing to another key than its epoch's leaves every reader holding the epoch's key unable to judge it (#3194).
    content-key-commitment-cursor-past-unavailable | CursorPastUnavailable=TRUE | VerdictsAreCanonical | A cursor moved past an update the reader could not judge records a verdict no committed key gave (#3194).
    `,
  );
