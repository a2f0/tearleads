//! Unit tests for typed storage-full classification across engine error layers.

use std::io::{Error, ErrorKind};

use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_client::schema::SchemaError;

use crate::backup::EngineBackupError;
use crate::blobs::BlobError;
use crate::editing::EditingError;
use crate::sync::SyncError;
use crate::vfs::VfsError;

#[test]
fn blob_error_from_io_classifies_storage_full_and_quota_errors() {
    let enospc = BlobError::from(Error::from(ErrorKind::StorageFull));
    assert!(enospc.is_storage_full());
    assert!(matches!(enospc, BlobError::StorageFull(_)));

    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    {
        let edquot = BlobError::from(Error::from_raw_os_error(69));
        assert!(edquot.is_storage_full());
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let edquot = BlobError::from(Error::from_raw_os_error(122));
        assert!(edquot.is_storage_full());
    }

    let perm = BlobError::from(Error::from(ErrorKind::PermissionDenied));
    assert!(!perm.is_storage_full());
    assert!(matches!(perm, BlobError::Io(_)));
}

#[test]
fn storage_full_propagates_through_repo_schema_sync_backup_editing_and_vfs() {
    let port_full = PortError::StorageFull("SQLITE_FULL: database or disk is full".to_owned());
    assert!(port_full.is_storage_full());

    let schema_full = SchemaError::Storage(port_full.clone());
    assert!(schema_full.is_storage_full());
    assert!(!SchemaError::Refused("ahead".to_owned()).is_storage_full());

    let repo_storage = RepoError::Storage(port_full.clone());
    let repo_schema = RepoError::from(schema_full.clone());
    let repo_rollback = RepoError::savepoint_rollback_failed("inner".to_owned(), port_full.clone());
    assert!(repo_storage.is_storage_full());
    assert!(repo_schema.is_storage_full());
    assert!(repo_rollback.is_storage_full());
    assert!(!RepoError::InvalidInput("bad".to_owned()).is_storage_full());

    let blob_full = BlobError::StorageFull("QuotaExceededError".to_owned());
    let sync_port = SyncError::Port(port_full.clone());
    let sync_repo = SyncError::Repo(repo_storage.clone());
    let sync_blob = SyncError::Blob(blob_full.clone());
    let sync_nested = SyncError::FolderKeyNotRenewed {
        container_id: "c1".to_owned(),
        reason: Box::new(SyncError::Port(port_full.clone())),
    };
    for err in [&sync_port, &sync_repo, &sync_blob, &sync_nested] {
        assert!(err.is_storage_full());
        assert!(err.blocks_best_effort_followup());
        assert!(err.is_temporary());
        assert!(!err.is_transient_failure());
    }
    assert!(!SyncError::Protocol("bad".to_owned()).is_storage_full());

    assert!(EngineBackupError::Blob(blob_full.clone()).is_storage_full());
    assert!(EngineBackupError::Repo(repo_storage.clone()).is_storage_full());
    assert!(EngineBackupError::Schema(schema_full).is_storage_full());
    assert!(EngineBackupError::Port(port_full.clone()).is_storage_full());
    assert!(!EngineBackupError::InvalidArchive("bad".to_owned()).is_storage_full());

    assert!(EditingError::Repo(repo_storage.clone()).is_storage_full());
    assert!(EditingError::Sync(sync_blob).is_storage_full());
    assert!(EditingError::Port(port_full.clone()).is_storage_full());
    assert!(!EditingError::InvalidInput("bad".to_owned()).is_storage_full());

    assert!(VfsError::Repo(repo_storage).is_storage_full());
    assert!(VfsError::Blob(blob_full).is_storage_full());
    assert!(VfsError::Sync(sync_port).is_storage_full());
    assert!(VfsError::Port(port_full).is_storage_full());
    assert!(!VfsError::NotFound("missing".to_owned()).is_storage_full());
}
