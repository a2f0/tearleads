import type { NegativeControl } from "./protocolNegativeControlTypes";

const ROOT_ACCESS_MODULE = "formal/tla/document-sync/RootAccessPropagation.tla";
const ROOT_ACCESS_CONFIG = "formal/tla/document-sync/RootAccessPropagation.cfg";

function rootAccessControl(
  id: string,
  flag: string,
  kind: NegativeControl["expect"]["kind"],
  name: string,
  why: string,
): NegativeControl {
  return {
    id,
    module: ROOT_ACCESS_MODULE,
    config: ROOT_ACCESS_CONFIG,
    constants: { [flag]: "FALSE" },
    expect: { kind, name },
    why,
  };
}

export const ROOT_ACCESS_PROPAGATION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    rootAccessControl(
      "root-access-reconciles-failed-sweep",
      "RequireCompleteSweep",
      "invariant",
      "NoPartialSweepDemotion",
      "Reconciling a partial or failed root-membership sweep demotes unseen live roots from later pages (#3898).",
    ),
    rootAccessControl(
      "root-access-derives-doc-from-optimistic-links",
      "DeriveDocFromServerLinks",
      "invariant",
      "QuiescentAccessMatchesServer",
      "Deriving document effective access from optimistic document_container_projection instead of server-accepted links locks out or over-promotes documents during pending relinks (#3898).",
    ),
    rootAccessControl(
      "root-access-drops-unlinks-on-replace",
      "PreserveUnlinksOnReplace",
      "invariant",
      "QuiescentAccessMatchesServer",
      "Dropping server-accepted Unlink rows when coalescing a replace_linked_containers placement breaks access derivation for chained moves and missing-source Trash moves (#3898).",
    ),
    rootAccessControl(
      "root-access-drops-remote-reparent-source",
      "UpdateMoveSourceOnRemoteMove",
      "invariant",
      "CancelledMoveRestoresServerParent",
      "Preserving an optimistic local container.move parent without updating source_container_id drops concurrent remote reparents when the move is later cancelled (#3898).",
    ),
    rootAccessControl(
      "root-access-applies-while-org-paused",
      "DeferPausedOrg",
      "invariant",
      "PausedOrgUnmodified",
      "Applying root-membership access updates while an organization is paused mutates frozen org access before sync resumes (#3898).",
    ),
    rootAccessControl(
      "root-access-skips-crawl-on-org-resume",
      "CrawlOnOrgResume",
      "liveness",
      "Converges",
      "Resuming a paused organization without requesting a root crawl leaves deferred policy access changes unapplied (#3898).",
    ),
    rootAccessControl(
      "root-access-skips-roster-admin-owe",
      "ResetRosterOnAdminPromotion",
      "invariant",
      "RosterAdminOwesListing",
      "Promoting Roster Profiles to admin without resetting its watermark and owing a document-lane listing leaves previously withheld roster profiles unlisted (#3898).",
    ),
  ];
