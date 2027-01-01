import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTAINER_DEPTH_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/ContainerDepth",
    `
    container-create-exceeds-readable-depth | GuardCreateDepth=FALSE | HonestReadsAvailable | Creating below the maximum readable path strands the new container (#2365).
    container-move-exceeds-readable-depth | GuardMoveDepth=FALSE | HonestReadsAvailable | Moving a leaf below the maximum readable path strands it (#2365).
    container-move-strands-deep-descendant | GuardSubtreeDepth=FALSE | HonestReadsAvailable | A moved root can fit while a descendant becomes unreadable (#2365).
    container-reader-bound-below-commit-bound | ClientReadMax=2 | HonestReadsAvailable | A reader that walks fewer containers than writers may commit cannot read the deepest honest path (#2365 H1).
    container-move-under-own-descendant | GuardMoveCycle=FALSE | PathsReachRoot | Moving a container under its own descendant detaches the cycle from the root.
    `,
  );
