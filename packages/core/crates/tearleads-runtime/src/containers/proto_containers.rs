//! Stateful Protobuf handlers for `EngineContainerService` (CRUD, tree queries,
//! primary document, recovery folders, and delegation to device-first mutations /
//! delete / purge / Trash).

use tearleads_client::repos::container_attribution::{
    VerifiedAccessObjectKind, list_container_verified_attribution,
};
use tearleads_client::repos::containers::{ContainerRecord, get_container, list_all_containers};
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, summarize_document_contributors};
use tearleads_proto::engine::v1::{
    BootstrapLocalRootContainerRequest, BootstrapLocalRootContainerResponse,
    CancelContainerMoveRequest, CancelContainerMoveResponse, ContainerSummary, ContainerSyncState,
    CreateChildContainerRequest, CreateChildContainerResponse, DeleteContainerRequest,
    DeleteContainerResponse, DiscardBlockedContainerCreateRequest,
    DiscardBlockedContainerCreateResponse, DiscardRecoveryFolderRequest,
    DiscardRecoveryFolderResponse, DocumentBlameContributor, EmptyTrashRequest, EmptyTrashResponse,
    EngineContainerServiceHandler, EnsureSystemContainerRequest, EnsureSystemContainerResponse,
    GetContainerRequest, GetContainerResponse, ListContainerAttributionRequest,
    ListContainerAttributionResponse, ListContainersRequest, ListContainersResponse,
    ListRecoveryFoldersRequest, ListRecoveryFoldersResponse, MoveContainerRequest,
    MoveContainerResponse, PurgeContainerRequest, PurgeContainerResponse, RenameContainerRequest,
    RenameContainerResponse, SetContainerIconRequest, SetContainerIconResponse,
    SetContainerPrimaryDocumentRequest, SetContainerPrimaryDocumentResponse,
    UpsertContainerRequest, UpsertContainerResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::blobs::proto_provenance::encode_access_event_attribution_proto;
use crate::commands_bootstrap::bootstrap_local_root_container_core;
use crate::containers::commands_containers::upsert_container_core;
use crate::containers::commands_containers_summary::{
    ContainerSyncStateKind, EnrichedContainerSummary, build_container_summaries,
};
use crate::containers::proto_containers_mutations::{
    handle_cancel_container_move, handle_create_child_container, handle_delete_container,
    handle_discard_blocked_container_create, handle_empty_trash, handle_ensure_system_container,
    handle_move_container, handle_purge_container, handle_rename_container,
    handle_set_container_icon,
};
use crate::containers::proto_containers_recovery::{
    handle_discard_recovery_folder, handle_list_recovery_folders,
    handle_set_container_primary_document,
};
use crate::documents::proto_documents_attribution::{
    encode_verified_attribution_span_proto, load_own_device_label_map,
    read_runtime_document_attribution_context, spans_to_attribution_intervals,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::read_transaction::ReadTransaction;
use crate::sync::recovery::sync_root_refresh_runtime::is_reserved_org_root_slot;

const CONTAINER_CRUD_SLICES: &[SliceId] = &[
    SliceId::Explorer,
    SliceId::Favorites,
    SliceId::OrgManager,
    SliceId::SystemMonitor,
];

pub(crate) fn encode_container_summary(item: EnrichedContainerSummary<'_>) -> ContainerSummary {
    let c = item.record;
    let sync_state = match item.sync_state {
        ContainerSyncStateKind::LocalOnly => ContainerSyncState::LocalOnly,
        ContainerSyncStateKind::Pending => ContainerSyncState::Pending,
        ContainerSyncStateKind::Synced => ContainerSyncState::Synced,
        ContainerSyncStateKind::Blocked => ContainerSyncState::Blocked,
    };
    // The page takes a root without a role for the user's own. Reserved
    // organization roots (Organization Metadata and Roster Profiles) are roots
    // as well and must keep their claimed slot until proved.
    let reserved_root_slot = item.claimed_system_slot.as_ref().filter(|slot| {
        c.parent_id.is_none() && is_reserved_org_root_slot(&c.organization_id, slot)
    });
    let system_slot = c.system_slot.as_ref().or(reserved_root_slot).cloned();
    ContainerSummary {
        id: c.id.clone(),
        organization_id: c.organization_id.clone(),
        parent_id: c.parent_id.clone(),
        metadata_document_id: c.metadata_document_id.clone(),
        display_name: c.display_name.clone(),
        icon: c.icon.clone(),
        system_slot,
        effective_access_level: c.effective_access_level.clone(),
        root_lane_member: c.root_lane_member,
        local_created_at: c.local_created_at.clone(),
        local_updated_at: c.local_updated_at.clone(),
        server_created_at: c.server_created_at.clone(),
        server_updated_at: c.server_updated_at.clone(),
        primary_document_id: item.primary_document_id,
        sync_state: sync_state.into(),
        claimed_system_slot: item.claimed_system_slot,
    }
}

impl<H: EngineHostCallbacks> EngineContainerServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn bootstrap_local_root_container(
        &mut self,
        request: BootstrapLocalRootContainerRequest,
    ) -> Result<BootstrapLocalRootContainerResponse, Self::Error> {
        let explicit_id = validate_opt_non_empty(request.container_id.as_deref(), "containerId")?;
        let explicit_org =
            validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?;
        let peer_seed =
            validate_opt_non_empty(request.runtime_peer_seed.as_deref(), "runtimePeerSeed")?;
        let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
        let (container_id, created) = bootstrap_local_root_container_core(
            self.host,
            explicit_id,
            explicit_org,
            peer_seed,
            user_id,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        if created {
            self.state.bump_slices(CONTAINER_CRUD_SLICES);
        }
        Ok(BootstrapLocalRootContainerResponse {
            container_id,
            created,
        })
    }

    fn get_container(
        &mut self,
        request: GetContainerRequest,
    ) -> Result<GetContainerResponse, Self::Error> {
        let id = require_non_empty(&request.id, "id")?;
        let _read = ReadTransaction::begin(self.host);
        let mut storage = HostStoragePort::new(self.host);
        let found = get_container(&mut storage, id)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let container = match found {
            Some(record) => build_container_summaries(
                &mut storage,
                std::slice::from_ref(&record),
                &mut self.state.primary_doc_cache,
            )
            .map_err(EngineProtoError::from_cmd_err)?
            .into_iter()
            .next()
            .map(encode_container_summary),
            None => None,
        };
        Ok(GetContainerResponse { container })
    }

    fn list_containers(
        &mut self,
        request: ListContainersRequest,
    ) -> Result<ListContainersResponse, Self::Error> {
        let org_filter =
            validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?;
        let mut storage = HostStoragePort::new(self.host);
        let all = list_all_containers(&mut storage)
            .and_then(|all| without_refused_roots(&mut storage, all))
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let filtered: Vec<ContainerRecord> = all
            .into_iter()
            .filter(|c| org_filter.is_none_or(|org| c.organization_id == org))
            .collect();
        let containers =
            build_container_summaries(&mut storage, &filtered, &mut self.state.primary_doc_cache)
                .map_err(EngineProtoError::from_cmd_err)?
                .into_iter()
                .map(encode_container_summary)
                .collect();
        Ok(ListContainersResponse { containers })
    }

    fn upsert_container(
        &mut self,
        request: UpsertContainerRequest,
    ) -> Result<UpsertContainerResponse, Self::Error> {
        let id = require_non_empty(&request.id, "id")?.to_owned();
        let organization_id =
            require_non_empty(&request.organization_id, "organizationId")?.to_owned();
        let parent_id =
            validate_opt_non_empty(request.parent_id.as_deref(), "parentId")?.map(str::to_owned);
        let root_lane_member = request.root_lane_member.unwrap_or(parent_id.is_none());
        let now_iso = format_epoch_ms_iso(self.host.now_ms());
        let record = ContainerRecord {
            id: id.clone(),
            organization_id,
            parent_id,
            metadata_document_id: validate_opt_non_empty(
                request.metadata_document_id.as_deref(),
                "metadataDocumentId",
            )?
            .map(str::to_owned),
            system_slot: validate_opt_non_empty(request.system_slot.as_deref(), "systemSlot")?
                .map(str::to_owned),
            display_name: validate_opt_non_empty(request.display_name.as_deref(), "displayName")?
                .map(str::to_owned),
            icon: validate_opt_non_empty(request.icon.as_deref(), "icon")?.map(str::to_owned),
            effective_access_level: validate_opt_non_empty(
                request.effective_access_level.as_deref(),
                "effectiveAccessLevel",
            )?
            .unwrap_or("admin")
            .to_owned(),
            root_lane_member,
            local_created_at: validate_opt_non_empty(
                request.local_created_at.as_deref(),
                "localCreatedAt",
            )?
            .unwrap_or(&now_iso)
            .to_owned(),
            local_updated_at: validate_opt_non_empty(
                request.local_updated_at.as_deref(),
                "localUpdatedAt",
            )?
            .unwrap_or(&now_iso)
            .to_owned(),
            server_created_at: validate_opt_non_empty(
                request.server_created_at.as_deref(),
                "serverCreatedAt",
            )?
            .map(str::to_owned),
            server_updated_at: validate_opt_non_empty(
                request.server_updated_at.as_deref(),
                "serverUpdatedAt",
            )?
            .map(str::to_owned),
        };
        upsert_container_core(self.host, &record).map_err(EngineProtoError::from_cmd_err)?;
        self.state.bump_slices(CONTAINER_CRUD_SLICES);
        Ok(UpsertContainerResponse { id })
    }

    fn set_container_primary_document(
        &mut self,
        request: SetContainerPrimaryDocumentRequest,
    ) -> Result<SetContainerPrimaryDocumentResponse, Self::Error> {
        handle_set_container_primary_document(self, &request)
    }

    fn list_recovery_folders(
        &mut self,
        request: ListRecoveryFoldersRequest,
    ) -> Result<ListRecoveryFoldersResponse, Self::Error> {
        handle_list_recovery_folders(self, request)
    }

    fn discard_recovery_folder(
        &mut self,
        request: DiscardRecoveryFolderRequest,
    ) -> Result<DiscardRecoveryFolderResponse, Self::Error> {
        handle_discard_recovery_folder(self, &request)
    }

    fn create_child_container(
        &mut self,
        request: CreateChildContainerRequest,
    ) -> Result<CreateChildContainerResponse, Self::Error> {
        handle_create_child_container(self, &request)
    }

    fn ensure_system_container(
        &mut self,
        request: EnsureSystemContainerRequest,
    ) -> Result<EnsureSystemContainerResponse, Self::Error> {
        handle_ensure_system_container(self, &request)
    }

    fn rename_container(
        &mut self,
        request: RenameContainerRequest,
    ) -> Result<RenameContainerResponse, Self::Error> {
        handle_rename_container(self, &request)
    }

    fn set_container_icon(
        &mut self,
        request: SetContainerIconRequest,
    ) -> Result<SetContainerIconResponse, Self::Error> {
        handle_set_container_icon(self, &request)
    }

    fn move_container(
        &mut self,
        request: MoveContainerRequest,
    ) -> Result<MoveContainerResponse, Self::Error> {
        handle_move_container(self, &request)
    }

    fn cancel_container_move(
        &mut self,
        request: CancelContainerMoveRequest,
    ) -> Result<CancelContainerMoveResponse, Self::Error> {
        handle_cancel_container_move(self, &request)
    }

    fn discard_blocked_container_create(
        &mut self,
        request: DiscardBlockedContainerCreateRequest,
    ) -> Result<DiscardBlockedContainerCreateResponse, Self::Error> {
        handle_discard_blocked_container_create(self, &request)
    }

    fn delete_container(
        &mut self,
        request: DeleteContainerRequest,
    ) -> Result<DeleteContainerResponse, Self::Error> {
        handle_delete_container(self, &request)
    }

    fn purge_container(
        &mut self,
        request: PurgeContainerRequest,
    ) -> Result<PurgeContainerResponse, Self::Error> {
        handle_purge_container(self, &request)
    }

    fn empty_trash(
        &mut self,
        request: EmptyTrashRequest,
    ) -> Result<EmptyTrashResponse, Self::Error> {
        handle_empty_trash(self, &request)
    }

    fn list_container_attribution(
        &mut self,
        request: ListContainerAttributionRequest,
    ) -> Result<ListContainerAttributionResponse, Self::Error> {
        let container_id = require_non_empty(&request.container_id, "containerId")?;
        let mut storage = HostStoragePort::new(self.host);
        let access_records = list_container_verified_attribution(
            &mut storage,
            VerifiedAccessObjectKind::Container,
            container_id,
        )
        .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let meta_attr = read_runtime_document_attribution_context(
            self.host,
            self.state,
            CONTAINER_METADATA_APP_KIND,
            container_id,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        let intervals = spans_to_attribution_intervals(&meta_attr.spans);
        let metadata_contributors = summarize_document_contributors(&intervals)
            .into_iter()
            .map(|c| DocumentBlameContributor {
                writer_user_id: c.writer_user_id,
                writer_key_fingerprint: c.writer_key_fingerprint,
                op_count: c.op_count,
            })
            .collect();
        let (own_user_id, device_labels) = load_own_device_label_map(self.host, self.state);
        let access_events = access_records
            .into_iter()
            .map(|rec| encode_access_event_attribution_proto(rec, &own_user_id, &device_labels))
            .collect();
        let metadata_spans = meta_attr
            .spans
            .into_iter()
            .map(|span| encode_verified_attribution_span_proto(span, &own_user_id, &device_labels))
            .collect();
        Ok(ListContainerAttributionResponse {
            container_id: container_id.to_owned(),
            access_events,
            metadata_spans,
            metadata_contributors,
        })
    }
}
