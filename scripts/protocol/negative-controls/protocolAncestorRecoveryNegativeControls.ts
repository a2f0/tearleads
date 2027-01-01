import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const ANCESTOR_RECOVERY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/AncestorRecovery",
    `
    ancestor-read-requires-current-parent | StrictReadParentPin=TRUE | HonestReadsAvailable | Accepting only the parent's current epoch for reads makes the first root rotation refuse every honest descendant read.
    ancestor-read-trusts-epoch-range | CheckSignedLineage=FALSE | UnknownEpochRefused | Without the signed-lineage check a read accepts a root epoch the server invented because it falls inside a numeric range.
    ancestor-write-over-stale-pin | CheckWriteCurrency=FALSE | StaleWritesRefused | Without the write currency rule a write commits over a path whose child or grandchild still pins a retired parent epoch.
    ancestor-writer-cannot-repair | WriterRepairs=FALSE | liveness:WriterEventuallyWrites | A writer that cannot re-key its own stale path after a root rotation can never write again without another device acting first.
    `,
  );
