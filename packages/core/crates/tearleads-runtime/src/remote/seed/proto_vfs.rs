//! Stateful Protobuf handlers for `EngineVfsService`.

use tearleads_engine::blobs::{BlobError, BlobStorePort};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::peer_claim::{PeerIdDerivationInput, derive_peer_id_with_optional_key};
use tearleads_engine::vfs::{
    VfsAttr as EngineVfsAttr, VfsEntryKind as EngineVfsEntryKind, VfsError, VfsNoteWriteInput,
    vfs_read_file_bounded, vfs_readdir, vfs_stat, vfs_update_note_with_peer_resolver,
};
use tearleads_proto::engine::v1::{
    EngineVfsServiceHandler, VfsAttr, VfsDirEntry, VfsEntryKind, VfsReadDirRequest,
    VfsReadDirResponse, VfsReadFileRequest, VfsReadFileResponse, VfsStatRequest, VfsStatResponse,
    VfsUpdateNoteRequest, VfsUpdateNoteResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::backup::commands_backup::MAX_BACKUP_ARCHIVE_BYTES;
use crate::blobs::proto_blobs::override_ref;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::session_state::WasmEngineState;
use crate::slice_dirty::dirty_slices_for_document_write;

struct LazyEncryptedBlobStore<'a, H: EngineHostCallbacks> {
    host: &'a H,
    state: &'a WasmEngineState,
    override_enc: Option<(&'a [u8], &'a str)>,
}

impl<H: EngineHostCallbacks> BlobStorePort for LazyEncryptedBlobStore<'_, H> {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let enc = self
            .state
            .resolve_blob_encryption_raw(self.override_enc)
            .map_err(|(_, msg)| BlobError::InvalidInput(msg))?;
        let mut store = enc
            .open_store(self.host)
            .map_err(|(_, msg)| BlobError::Io(msg))?;
        store.read_blob(storage_key)
    }

    fn write_blob(&mut self, _storage_key: &str, _bytes: &[u8]) -> Result<(), BlobError> {
        Err(BlobError::InvalidInput(
            "VFS blob store is read-only".to_owned(),
        ))
    }

    fn delete_blob(&mut self, _storage_key: &str) -> Result<(), BlobError> {
        Err(BlobError::InvalidInput(
            "VFS blob store is read-only".to_owned(),
        ))
    }
}

fn map_vfs_err(err: &VfsError) -> EngineProtoError {
    if err.is_storage_full() {
        return EngineProtoError::from_cmd_err(("storage_full", err.to_string()));
    }
    let code = match err {
        VfsError::NotFound(_) => ErrorCode::NotFound,
        VfsError::TooLarge(_) => ErrorCode::ResourceExhausted,
        VfsError::Invalid(_)
        | VfsError::ReadOnly(_)
        | VfsError::NotDirectory(_)
        | VfsError::IsDirectory(_)
        | VfsError::Blob(BlobError::InvalidInput(_)) => ErrorCode::InvalidArgument,
        VfsError::Render(_)
        | VfsError::Repo(_)
        | VfsError::Blob(_)
        | VfsError::Crdt(_)
        | VfsError::Sync(_)
        | VfsError::Port(_) => ErrorCode::Internal,
    };
    EngineProtoError {
        code,
        message: err.to_string(),
    }
}

fn encode_vfs_attr(attr: EngineVfsAttr) -> VfsAttr {
    let kind = match attr.kind {
        EngineVfsEntryKind::Directory => VfsEntryKind::Directory,
        EngineVfsEntryKind::File => VfsEntryKind::File,
    };
    VfsAttr {
        inode: attr.inode,
        kind: kind.into(),
        size: attr.size,
        mode: attr.mode,
        writable: attr.writable,
        updated_at: attr.updated_at,
        entity_id: attr.entity_id,
    }
}

enum PeerIdSource<'a> {
    Explicit(u64),
    Seed {
        runtime_seed: &'a str,
        user_id: Option<&'a str>,
    },
}

fn parse_peer_id_source<'a>(
    peer_id: Option<u64>,
    runtime_peer_seed: Option<&'a str>,
    user_id: Option<&'a str>,
) -> Result<PeerIdSource<'a>, EngineProtoError> {
    match (peer_id, runtime_peer_seed) {
        (Some(_), Some(_)) => Err(EngineProtoError::invalid_argument(
            "vfsUpdateNote cannot combine 'peerId' with 'runtimePeerSeed'",
        )),
        (Some(0), None) => Err(EngineProtoError::invalid_argument(
            "peerId must be non-zero",
        )),
        (Some(pid), None) => Ok(PeerIdSource::Explicit(pid)),
        (None, Some(runtime_seed)) => Ok(PeerIdSource::Seed {
            runtime_seed,
            user_id,
        }),
        (None, None) => Err(EngineProtoError::invalid_argument(
            "vfsUpdateNote requires either 'runtimePeerSeed' or a non-zero 'peerId'",
        )),
    }
}

fn resolve_vfs_peer_for_doc(
    editing_sessions: &tearleads_engine::editing::DocumentSessionManager,
    peer_source: &PeerIdSource<'_>,
    resolved_user_id: Option<&str>,
    claim_signer: Option<&tearleads_engine::sync::peer_claim::PeerClaimSigner>,
    doc: &tearleads_client::repos::documents::DocumentRecord,
) -> Result<u64, VfsError> {
    if let Some(session) = editing_sessions.get(&doc.local_id) {
        if session.unsaved_local_edits() {
            return Err(VfsError::Invalid(format!(
                "document '{}' has unsaved edits in an open editing session",
                doc.local_id
            )));
        }
        if !session.can_write() {
            return Err(VfsError::ReadOnly(format!(
                "document '{}' has a read-only open editing session",
                doc.local_id
            )));
        }
    }
    match *peer_source {
        PeerIdSource::Explicit(pid) => Ok(pid),
        PeerIdSource::Seed {
            runtime_seed,
            user_id,
        } => derive_peer_id_with_optional_key(&PeerIdDerivationInput {
            runtime_seed: Some(runtime_seed),
            base_peer_id: 1,
            user_id: user_id.or(resolved_user_id),
            app_kind: DOCUMENTS_APP_KIND,
            local_id: &doc.local_id,
            document_id: doc.document_id.as_deref(),
            recovery_document_id: doc.recovery_document_id.as_deref(),
            peer_salt: doc.peer_salt.as_deref(),
            device_signing_public_key: claim_signer.map(|s| s.public_key.as_slice()),
        })
        .map_err(VfsError::from),
    }
}

impl<H: EngineHostCallbacks> EngineVfsServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn vfs_stat(&mut self, request: VfsStatRequest) -> Result<VfsStatResponse, Self::Error> {
        let path = require_non_empty(&request.path, "path")?;
        let mut storage = HostStoragePort::new(self.host);
        let attr = vfs_stat(&mut storage, path).map_err(|e| map_vfs_err(&e))?;
        Ok(VfsStatResponse {
            attr: Some(encode_vfs_attr(attr)),
        })
    }

    fn vfs_read_dir(
        &mut self,
        request: VfsReadDirRequest,
    ) -> Result<VfsReadDirResponse, Self::Error> {
        let path = require_non_empty(&request.path, "path")?;
        let mut storage = HostStoragePort::new(self.host);
        let entries = vfs_readdir(&mut storage, path).map_err(|e| map_vfs_err(&e))?;
        Ok(VfsReadDirResponse {
            entries: entries
                .into_iter()
                .map(|entry| VfsDirEntry {
                    name: entry.name,
                    attr: Some(encode_vfs_attr(entry.attr)),
                })
                .collect(),
        })
    }

    fn vfs_read_file(
        &mut self,
        request: VfsReadFileRequest,
    ) -> Result<VfsReadFileResponse, Self::Error> {
        let path = require_non_empty(&request.path, "path")?;
        let mut storage = HostStoragePort::new(self.host);
        let mut blobs = LazyEncryptedBlobStore {
            host: self.host,
            state: self.state,
            override_enc: override_ref(request.encryption.as_ref()),
        };
        let data = vfs_read_file_bounded(&mut storage, &mut blobs, path, MAX_BACKUP_ARCHIVE_BYTES)
            .map_err(|e| map_vfs_err(&e))?;
        Ok(VfsReadFileResponse { data })
    }

    fn vfs_update_note(
        &mut self,
        request: VfsUpdateNoteRequest,
    ) -> Result<VfsUpdateNoteResponse, Self::Error> {
        let folder_path = require_non_empty(&request.folder_path, "folderPath")?;
        let file_name = require_non_empty(&request.file_name, "fileName")?;
        if request.content_utf8.len() > MAX_BACKUP_ARCHIVE_BYTES {
            return Err(EngineProtoError {
                code: ErrorCode::ResourceExhausted,
                message: format!(
                    "note content ({} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit",
                    request.content_utf8.len()
                ),
            });
        }
        let runtime_seed =
            validate_opt_non_empty(request.runtime_peer_seed.as_deref(), "runtimePeerSeed")?;
        let explicit_user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
        let fallback_user_id = self
            .state
            .sync
            .as_ref()
            .map(|r| r.engine.config().user_id.as_str());
        let peer_source = parse_peer_id_source(
            request.peer_id,
            runtime_seed,
            explicit_user_id.or(fallback_user_id),
        )?;
        let now_iso = match validate_opt_non_empty(request.now_iso.as_deref(), "nowIso")? {
            Some(explicit) => explicit.to_owned(),
            None => format_epoch_ms_iso(self.host.now_ms()),
        };

        let mut storage = HostStoragePort::new(self.host);
        let mut rng = HostRng::new(self.host);
        let resolved_user_id = match peer_source {
            PeerIdSource::Seed { user_id, .. } => user_id,
            PeerIdSource::Explicit(_) => None,
        }
        .or_else(|| {
            self.state
                .sync
                .as_ref()
                .map(|rt| rt.engine.config().user_id.as_str())
                .filter(|s| !s.is_empty())
        });
        let claim_signer = match peer_source {
            PeerIdSource::Seed { .. } => {
                crate::sync::sync_stored_device::resolve_active_peer_claim_signer(
                    &mut storage,
                    self.state,
                    resolved_user_id,
                )
            }
            PeerIdSource::Explicit(_) => None,
        };
        let editing_sessions = &self.state.editing_sessions;
        let outcome = vfs_update_note_with_peer_resolver(
            &mut storage,
            &mut rng,
            &VfsNoteWriteInput {
                folder_path,
                file_name,
                content_utf8: &request.content_utf8,
                now_iso: &now_iso,
                claim_signer: claim_signer.as_ref(),
            },
            |doc| {
                resolve_vfs_peer_for_doc(
                    editing_sessions,
                    &peer_source,
                    resolved_user_id,
                    claim_signer.as_ref(),
                    doc,
                )
            },
        )
        .map_err(|e| map_vfs_err(&e))?;

        if outcome.queued_update_id.is_some() {
            let _ = self.state.editing_sessions.close_session(&outcome.local_id);
            if let Some(ref mut sync) = self.state.sync
                && sync.engine.lifecycle() == SyncEngineLifecycle::Active
            {
                sync.request_document_sync(outcome.local_id.clone(), outcome.document_id.clone());
            }
            let dirty = dirty_slices_for_document_write(
                Some("note"),
                outcome.slice_changes.calendar,
                outcome.slice_changes.contact,
            );
            self.state.bump_slices(&dirty);
        }

        Ok(VfsUpdateNoteResponse {
            local_id: outcome.local_id,
            document_id: outcome.document_id,
            file_name: outcome.file_name,
            title: outcome.title,
            queued_update_id: outcome.queued_update_id,
            byte_length: u64::try_from(outcome.byte_length).unwrap_or(u64::MAX),
        })
    }
}
