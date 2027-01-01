import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SYSTEM_DESTINATION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    ...modelNegativeControls(
      "formal/tla/local-trust/authoring/ContainerAuthoring",
      `
    read-projection-authorizes-mutation | CheckAuthorAccess=FALSE | AcknowledgementsHaveAuthority | An API read projection must not let a read-only signer trust an echoed mutation (#2266).
    ack-accepts-unsigned-head | CheckAcknowledgedHead=FALSE | AcknowledgedCheckpointIsSigned | An acknowledgement naming a manifest or event hash the client never signed must not advance its checkpoint (#2716).
    `,
    ),
    ...modelNegativeControls(
      "formal/tla/local-trust/RootDocumentPriming",
      `
    root-acknowledgment-skips-document-priming | ReprimeAfterRemoteAcknowledgment=FALSE | DeferredDocumentsAreScheduled | A document deferred during root verification must be scheduled after acknowledgement (#2266).
    root-acknowledgment-never-reprimes-document | ReprimeAfterRemoteAcknowledgment=FALSE | liveness:DocumentEventuallySyncs | A document pass deferred before root acknowledgment must be scheduled again even if no further edit occurs.
    root-priming-counts-failed-acknowledgement | AcknowledgeOnlyOnSuccess=FALSE | RemoteRootIsAcknowledged | A failed root acknowledgement must not release pending document creates into a root the server does not hold.
    `,
    ),
    ...modelNegativeControls(
      "formal/tla/local-trust/SystemDestination",
      `
    system-slot-created-in-wrong-topology | RequireSystemTopology=FALSE | OnlyValidSystemTopology | Only the organization metadata slot may be a root; all other slots require a direct root parent, even with a truncated proof (#2266).
    root-manifest-crosses-organization | RequireRootScope=FALSE | RootWritesStayInOrganization | A signed foreign root cannot be relabeled by an unsigned projection (#2266).
    system-slot-crosses-organization | RequireSystemScope=FALSE | SystemWritesStayInOrganization | A missing local root row cannot select another organization's same-slot system container (#2266).
    session-root-from-view | PreserveSessionAcknowledgment=FALSE | OnlyServerRootsAcknowledged | Restoring or switching a local view cannot acknowledge a server root (#2266).
    shared-system-refused | RejectSharedSystem=TRUE | SharedSystemRemainsUsable | Extra recipients must not make a signed system destination unusable (#2266).
    cached-destination-can-move | PreserveDestinationIdentity=FALSE | CachedDestinationsNeverMove | Cached root and system roles require immutable signed parent identities (#2266).
    system-destination-trusts-listing | VerifyDestination=FALSE | OnlySignedSlotReceivesSystemWrites | A forged unsigned slot must not redirect private system writes.
    root-destination-ignores-session | RequireSessionRoot=FALSE | OnlyOwnRootReceivesLocalContent | A different signed root must not adopt the session pre-login content.
    root-destination-ignores-creator | RequireRootCreator=FALSE | OnlyUserCreatedRootReceivesLocalContent | An acknowledged root another identity created must not adopt the session pre-login content (#2278 M2).
    login-swaps-acknowledged-root | RefuseRootSwap=FALSE | OnlyServerRootsAcknowledged | A later unsigned login must not replace an acknowledged organization's root (#2278 M2).
    restore-clears-root-acknowledgements | PreserveAcknowledgmentsOnRestore=FALSE | OnlyServerRootsAcknowledged | A backup restore that discards root acknowledgements lets the next login acknowledge any root (#2365 finding 24).
    system-slot-created-by-writer | RequireSystemAdministrator=FALSE | OnlyAdministratorsCreateSlots | A root writer must not mint a system-slot decoy.
    `,
    ),
  ];
