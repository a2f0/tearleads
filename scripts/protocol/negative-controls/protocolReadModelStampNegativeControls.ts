import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const READ_MODEL_STAMP_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/realtime/OrganizationReadModelStamps",
    `
    read-model-cursor-allocated-outside-head-lock | SerializeAllocation=FALSE | CursorCoversChanges | Cursor allocation must be serialized under the head row lock so a later cursor cannot commit before an earlier one (#2522).
    read-model-group-stamp-outside-head-lock | StampUnderHeadLock=FALSE | CursorCoversChanges | A group membership stamp must use the cursor allocated under the head row lock, not a head read taken before it (#2522).
    read-model-admins-change-skips-directory | StampDirectoryOnAdminsChange=FALSE | CaughtUpDirectoryMatchesRole | The directory's content depends on the reader's role, so a change to Admins must stamp it or a new administrator never receives pending leave requests (#2666).
    read-model-committed-delta-before-last-stamp | DeltaAfterLastStamp=FALSE | CursorCoversChanges | A mutation's committed delta must be built after its last stamp, or a group write hands the client its final cursor without the second stamp's changes (#2903 P11).
    `,
  );
