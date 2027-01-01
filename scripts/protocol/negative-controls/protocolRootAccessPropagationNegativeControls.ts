import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const ROOT_ACCESS_PROPAGATION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/sharing/RootAccessPropagation",
    `
    root-access-reconciles-failed-sweep | RequireCompleteSweep=FALSE | NoPartialSweepDemotion | Reconciling a partial or failed root-membership sweep demotes unseen live roots from later pages (#3898).
    root-access-derives-doc-from-optimistic-links | DeriveDocFromServerLinks=FALSE | QuiescentAccessMatchesServer | Deriving document effective access from optimistic document_container_projection instead of server-accepted links locks out or over-promotes documents during pending relinks (#3898).
    root-access-drops-unlinks-on-replace | PreserveUnlinksOnReplace=FALSE | QuiescentAccessMatchesServer | Dropping server-accepted Unlink rows when coalescing a replace_linked_containers placement breaks access derivation for chained moves and missing-source Trash moves (#3898).
    root-access-drops-remote-reparent-source | UpdateMoveSourceOnRemoteMove=FALSE | CancelledMoveRestoresServerParent | Preserving an optimistic local container.move parent without updating source_container_id drops concurrent remote reparents when the move is later cancelled (#3898).
    root-access-applies-while-org-paused | DeferPausedOrg=FALSE | PausedOrgUnmodified | Applying root-membership access updates while an organization is paused mutates frozen org access before sync resumes (#3898).
    root-access-skips-crawl-on-org-resume | CrawlOnOrgResume=FALSE | liveness:Converges | Resuming a paused organization without requesting a root crawl leaves deferred policy access changes unapplied (#3898).
    `,
  );
