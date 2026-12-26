import type {
  ContainerNode,
  LocalSyncNotice,
  RecoveryFolder,
} from "@tearleads/client-sdk";
import { type MouseEvent, useId, useRef } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalHighlight,
  MiniAppModalPanel,
  MiniAppNoticeBanner,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";
import { getLocalSyncNoticePresentation } from "../../shared/syncAttentionPresentation";
import {
  partitionRecoveryFolders,
  type UseExplorerRecoveryFoldersParams,
  useExplorerRecoveryFolders,
} from "./useExplorerRecoveryFolders";

interface RecoveryFoldersProps extends UseExplorerRecoveryFoldersParams {
  hasDetachedRecoveryItems?: boolean | undefined;
  onContainerContextMenu: (event: MouseEvent<HTMLElement>, id: string) => void;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  setSelectedId: (id: string | null) => void;
}

function RecoveryFolderRow(params: {
  folder: RecoveryFolder;
  onDiscard: (folder: RecoveryFolder) => void;
  organizationLabel: string | null;
}) {
  const { folder, organizationLabel } = params;
  return (
    <MiniAppActions>
      <strong>{folder.name}</strong>
      {organizationLabel ? <span>({organizationLabel})</span> : null}
      <span>
        {folder.pendingUpdateCount} queued{" "}
        {folder.pendingUpdateCount === 1 ? "edit" : "edits"}
        {folder.hasStructuralIntent ? ", pending placement" : ""}
      </span>
      <MiniAppButton onClick={() => params.onDiscard(folder)}>
        Discard local copy
      </MiniAppButton>
    </MiniAppActions>
  );
}

function LocalOrphanFolderRow(params: {
  folder: ContainerNode;
  onContainerContextMenu: (event: MouseEvent<HTMLElement>, id: string) => void;
  organizationLabel: string | null;
  setSelectedId: (id: string | null) => void;
}) {
  const { folder, organizationLabel } = params;
  return (
    <MiniAppActions>
      <MiniAppButton onClick={() => params.setSelectedId(folder.id)}>
        {folder.name}
      </MiniAppButton>
      {organizationLabel ? <span>({organizationLabel})</span> : null}
      <span>
        {folder.metadataDocumentId ? "Pending folder move" : "Local folder"}
      </span>
      <MiniAppButton
        onClick={(event) => params.onContainerContextMenu(event, folder.id)}
        aria-label={`Actions for ${folder.name}`}
      >
        Actions
      </MiniAppButton>
    </MiniAppActions>
  );
}

function RecoveryNoticesSection(params: {
  notices: ReadonlyArray<LocalSyncNotice>;
  onDismiss: (noticeId: string) => void;
}) {
  if (params.notices.length === 0) return null;
  return (
    <section aria-label={EXPLORER_LABELS.recoveryNoticesHeading}>
      {params.notices.map((notice) => {
        const presentation = getLocalSyncNoticePresentation(notice);
        return (
          <MiniAppNoticeBanner
            description={presentation.description}
            dismissLabel={EXPLORER_LABELS.recoveryDismissNoticeAction}
            key={notice.id}
            onDismiss={() => params.onDismiss(notice.id)}
            title={presentation.title}
            tone={presentation.tone}
          />
        );
      })}
    </section>
  );
}

function RecoveryDiscardDialog(params: {
  busy: boolean;
  confirm: RecoveryFolder;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { busy, confirm, onCancel, onConfirm } = params;
  const titleId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(onCancel, cancelButtonRef, {
    escapeDisabled: busy,
  });

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <MiniAppModalForm
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          <h2 id={titleId}>Discard local folder copy?</h2>
          <MiniAppStatus>
            This permanently removes saved metadata and queued edits for{" "}
            <MiniAppModalHighlight>{confirm.name}</MiniAppModalHighlight>, and
            cancels pending links to this folder. Documents and remote data are
            kept.
          </MiniAppStatus>
          <MiniAppActions>
            <MiniAppButton
              ref={cancelButtonRef}
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </MiniAppButton>
            <MiniAppButton disabled={busy} type="submit">
              Discard local copy
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function RecoveryFolderRowsList(params: {
  folders: ReadonlyArray<RecoveryFolder>;
  localFolders: ReadonlyArray<ContainerNode>;
  onContainerContextMenu: RecoveryFoldersProps["onContainerContextMenu"];
  onDiscard: (folder: RecoveryFolder) => void;
  resolveOrgLabel?:
    | ((organizationId: string | null) => string | null)
    | undefined;
  setSelectedId: (id: string | null) => void;
}) {
  return (
    <>
      {params.localFolders.map((folder) => (
        <LocalOrphanFolderRow
          folder={folder}
          key={folder.id}
          onContainerContextMenu={params.onContainerContextMenu}
          organizationLabel={
            params.resolveOrgLabel?.(folder.organizationId) ?? null
          }
          setSelectedId={params.setSelectedId}
        />
      ))}
      {params.folders.map((folder) => (
        <RecoveryFolderRow
          folder={folder}
          key={folder.containerId}
          onDiscard={params.onDiscard}
          organizationLabel={
            params.resolveOrgLabel?.(folder.organizationId) ?? null
          }
        />
      ))}
    </>
  );
}

function DetachedOrganizationFoldersSection(params: {
  detachedFolders: ReadonlyArray<RecoveryFolder>;
  detachedLocalFolders: ReadonlyArray<ContainerNode>;
  onContainerContextMenu: RecoveryFoldersProps["onContainerContextMenu"];
  onDiscard: (folder: RecoveryFolder) => void;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  setSelectedId: (id: string | null) => void;
}) {
  if (
    params.detachedFolders.length === 0 &&
    params.detachedLocalFolders.length === 0
  ) {
    return null;
  }
  const resolveOrgLabel = (organizationId: string | null) =>
    organizationId
      ? (params.organizationNamesById?.get(organizationId) ?? organizationId)
      : null;

  return (
    <section aria-label={EXPLORER_LABELS.recoveryDetachedOrganizationsHeading}>
      <strong>{EXPLORER_LABELS.recoveryDetachedOrganizationsHeading}</strong>
      <MiniAppStatus>
        {EXPLORER_LABELS.recoveryDetachedOrganizationsDescription}
      </MiniAppStatus>
      <RecoveryFolderRowsList
        folders={params.detachedFolders}
        localFolders={params.detachedLocalFolders}
        onContainerContextMenu={params.onContainerContextMenu}
        onDiscard={params.onDiscard}
        resolveOrgLabel={resolveOrgLabel}
        setSelectedId={params.setSelectedId}
      />
    </section>
  );
}

export function ExplorerRecoveryFolders(params: RecoveryFoldersProps) {
  const state = useExplorerRecoveryFolders(params);
  const groups = partitionRecoveryFolders({
    accessibleOrganizationIds: params.accessibleOrganizationIds,
    folders: state.folders,
    localFolders: state.localFolders,
  });
  const showDetachedDocumentBanner =
    Boolean(params.hasDetachedRecoveryItems) && !groups.hasDetachedFolders;
  const showRetainedSection = groups.hasAnyFolders || Boolean(state.error);

  if (
    !showRetainedSection &&
    state.notices.length === 0 &&
    !showDetachedDocumentBanner
  ) {
    return null;
  }

  return (
    <>
      <RecoveryNoticesSection
        notices={state.notices}
        onDismiss={(noticeId) => void state.dismissNotice(noticeId)}
      />
      {showDetachedDocumentBanner ? (
        <MiniAppNoticeBanner
          description={EXPLORER_LABELS.recoveryDetachedOrganizationsDescription}
          title={EXPLORER_LABELS.recoveryDetachedOrganizationsHeading}
          tone="warning"
        />
      ) : null}
      {showRetainedSection ? (
        <section aria-label="Retained folders">
          {groups.hasAnyFolders ? (
            <MiniAppStatus>
              Folders kept on this device while their remote location is
              unavailable. Local folders can be opened or moved using their
              actions menu.
            </MiniAppStatus>
          ) : null}
          <MiniAppButton onClick={state.refresh}>Refresh list</MiniAppButton>
          {state.error ? (
            <MiniAppStatus tone="error">{state.error}</MiniAppStatus>
          ) : null}
          <RecoveryFolderRowsList
            folders={groups.activeFolders}
            localFolders={groups.activeLocalFolders}
            onContainerContextMenu={params.onContainerContextMenu}
            onDiscard={state.setConfirm}
            setSelectedId={params.setSelectedId}
          />
          <DetachedOrganizationFoldersSection
            detachedFolders={groups.detachedFolders}
            detachedLocalFolders={groups.detachedLocalFolders}
            onContainerContextMenu={params.onContainerContextMenu}
            onDiscard={state.setConfirm}
            organizationNamesById={params.organizationNamesById}
            setSelectedId={params.setSelectedId}
          />
          {state.confirm ? (
            <RecoveryDiscardDialog
              busy={state.busy}
              confirm={state.confirm}
              onCancel={() => state.setConfirm(null)}
              onConfirm={() => void state.discard()}
            />
          ) : null}
        </section>
      ) : null}
    </>
  );
}
