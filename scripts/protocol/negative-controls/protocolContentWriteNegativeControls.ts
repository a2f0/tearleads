import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTENT_WRITE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/ContentWriteAuthority",
    `
    content-write-unrefreshed-citations | RefreshMissingCitations=FALSE | HonestWritesRemainReadable | A write may cite a head committed after the reader fetched its projection; verify one fresh projection before refusing the frozen response.
    content-write-pinned-parent | ReadPinnedParent=TRUE | HonestWritesRemainReadable | Rebuilding from the original parent pin loses a later grant after the leaf advances (#2266).
    content-write-current-membership | ReadCurrentMembership=TRUE | HonestWritesRemainReadable | Current membership rejects a delayed write committed before the signer was removed (#2266).
    content-write-stale-submission | RequireCurrentCitations=FALSE | NewWritesUseCurrentAuthority | Without current path equality a removed writer submits a stale signed authorization (#2266).
    content-write-unauthorized-citation | CheckWriteAuthority=FALSE | CommittedWritesAreAuthorized | A write whose cited path no longer grants its signer write access must be refused at commit.
    content-write-reader-filtered-projection | ServeEveryWriteDependency=FALSE | CitedHeadsReachEveryReader | A projection filtered to the reader's own authorized paths omits the path a write through another link cites, so that reader can never verify it.
    content-write-delete-drops-cited-manifests | RetainManifestsOnDelete=FALSE | HonestWritesRemainReadable | Deleting an unlinked container together with its manifests leaves readers on the document's other links unable to verify writes made through it.
    content-write-rekey-after-frontier-lock | RekeyBeforeFrontierLock=FALSE | NewWritesUseCurrentAuthority | A carried rekey applied after the FOR SHARE frontier lock leaves the locked head rows stale in the same transaction, so a write citing the pre-rekey head commits against a superseded one.
    `,
  );
