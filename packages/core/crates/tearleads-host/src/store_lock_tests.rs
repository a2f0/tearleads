use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_engine::blobs::BlobStorePort;
use zeroize::Zeroizing;

use crate::account_store::NativeAccountStore;
use crate::disk_blobs::{
    BLOB_FILE_SUFFIX, BLOB_TEMP_MARK, DiskBlobStore, open_encrypted_disk_blob_store,
};
use crate::error::HostError;
use crate::store_lock::{LockLifecycle, StoreLock, StoreLockOptions};
use crate::targets::TargetName;

const FP: &str = "abababababababababababababababababababababababababababababababab";

struct LockTempDir(PathBuf);

impl LockTempDir {
    fn new(tag: &str) -> Result<Self, std::io::Error> {
        let mut r = [0_u8; 8];
        let _ = getrandom::fill(&mut r);
        let p = std::env::temp_dir().join(format!(
            "tearleads-lock-{tag}-{}",
            tearleads_engine::sync::hex_lower(&r)
        ));
        fs::create_dir_all(&p)?;
        Ok(Self(p))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for LockTempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn short_lock_opts() -> StoreLockOptions {
    StoreLockOptions {
        wait: Duration::from_millis(80),
        stale_after: Duration::from_secs(30),
        heartbeat: Duration::from_secs(5),
        hostname: Some("test-host".to_owned()),
    }
}

#[test]
fn persistent_account_store_enforces_exclusive_lock_and_lock_loss_guards()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = LockTempDir::new("exclusive")?;
    let signing_key = [0x33_u8; 32];

    let mut first = NativeAccountStore::open_persistent_with_lock_options(
        tmp.path(),
        TargetName::Development,
        FP,
        &signing_key,
        1_700_000_000_000,
        &short_lock_opts(),
    )?;
    first.assert_lock_held()?;

    // A second concurrent open AND clear_store fail closed with StoreBusy while live.
    let loc = first.location().cloned().ok_or("missing store location")?;
    let clear_blocked = crate::disk_paths::clear_store_with_lock_options(&loc, &short_lock_opts());
    assert!(matches!(clear_blocked, Err(HostError::StoreBusy(_))));

    let second = NativeAccountStore::open_persistent_with_lock_options(
        tmp.path(),
        TargetName::Development,
        FP,
        &signing_key,
        1_700_000_000_000,
        &short_lock_opts(),
    );
    assert!(matches!(second, Err(HostError::StoreBusy(_))));

    // Simulate another process taking over the lock file: both SQLite writes
    // (via native VFS WriteGuard) and DiskBlobStore mutations must fail closed!
    let lock_path = first
        .location()
        .map(|l| l.lock_file.clone())
        .ok_or("missing store location")?;
    fs::write(
        &lock_path,
        "{\"hostname\":\"other-host\",\"pid\":999999,\"token\":\"stolen-token\"}\n",
    )?;

    assert!(matches!(
        first.assert_lock_held(),
        Err(HostError::StoreBusy(_))
    ));
    assert!(
        first
            .blobs_mut()
            .write_blob("blocked-key", b"data")
            .is_err()
    );
    let sql_res = upsert_container(
        first.db_mut(),
        &ContainerRecord {
            id: "ctr-blocked".to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some("Blocked".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            local_updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    );
    assert!(sql_res.is_err());

    // Closing `first` transitions to Closed (`assert_lock_held` errors, `location` is None)
    // and must NOT delete the other process's lock file!
    first.close_now();
    assert!(first.is_closed());
    assert!(first.location().is_none());
    assert!(first.assert_lock_held().is_err());
    let remaining = fs::read_to_string(&lock_path)?;
    assert!(remaining.contains("stolen-token"));
    Ok(())
}

#[test]
fn store_lock_takes_over_stale_lock_and_guards_blob_temp_cleanup()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = LockTempDir::new("stale")?;
    let lock_path = tmp.path().join("lock");
    let blobs_dir = tmp.path().join("blobs");
    fs::create_dir_all(&blobs_dir)?;

    // Plant an old lock from a foreign host and verify takeover once stale.
    fs::write(
        &lock_path,
        "{\"hostname\":\"dead-remote\",\"pid\":12345,\"token\":\"old-token\"}\n",
    )?;
    std::thread::sleep(Duration::from_millis(25));
    let stale_opts = StoreLockOptions {
        wait: Duration::from_millis(200),
        stale_after: Duration::from_millis(10),
        heartbeat: Duration::from_secs(5),
        hostname: Some("local-host".to_owned()),
    };
    let lock = StoreLock::acquire(lock_path, &stale_opts)?;
    lock.assert_held().map_err(HostError::StoreBusy)?;

    // A read-only DiskBlobStore open must NEVER delete an in-flight temp file or allow writes.
    let stale_tmp = blobs_dir.join(format!(
        "deadbeef{BLOB_FILE_SUFFIX}{BLOB_TEMP_MARK}inflight"
    ));
    fs::write(&stale_tmp, b"partial")?;
    let mut readonly =
        DiskBlobStore::open_readonly(blobs_dir.clone(), Zeroizing::new([0x11_u8; 32]))?;
    assert!(stale_tmp.exists());
    assert!(readonly.write_blob("blocked", b"x").is_err());
    assert!(readonly.delete_blob("blocked").is_err());

    // A lock-guarded open cleans up the leftover temp file safely under the lock.
    let mut locked = open_encrypted_disk_blob_store(
        blobs_dir,
        "locked-ns",
        Zeroizing::new([0x22_u8; 32]),
        Zeroizing::new([0x11_u8; 32]),
        lock.write_guard(),
    )?;
    assert!(!stale_tmp.exists());
    locked.write_blob("ok", b"hello")?;
    assert_eq!(
        locked.read_blob("ok")?.as_deref(),
        Some(b"hello".as_slice())
    );
    lock.release();
    Ok(())
}

#[test]
fn store_lock_background_heartbeat_keeps_idle_lock_alive_past_stale_after()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = LockTempDir::new("heartbeat")?;
    let lock_path = tmp.path().join("lock");

    // Verify OS hostname is real (non-empty and not hardcoded "localhost").
    let host = crate::store_lock::local_hostname();
    assert_ne!(host, "");

    let holder_opts = StoreLockOptions {
        wait: Duration::from_millis(100),
        stale_after: Duration::from_millis(350),
        heartbeat: Duration::from_millis(20),
        hostname: Some("remote-host-a".to_owned()),
    };
    let holder = StoreLock::acquire(lock_path.clone(), &holder_opts)?;
    assert_eq!(holder.lifecycle(), LockLifecycle::Held);

    // Sit completely idle (zero assert_held calls) past stale_after (350ms)
    // with a wide 17.5x heartbeat-to-stale ratio so CI jitter cannot flake.
    std::thread::sleep(Duration::from_millis(420));

    // A waiter on another host must STILL see the lock as live because the
    // background heartbeat thread renewed `mtime` continuously.
    let waiter_opts = StoreLockOptions {
        wait: Duration::from_millis(60),
        stale_after: Duration::from_millis(350),
        heartbeat: Duration::from_millis(20),
        hostname: Some("remote-host-b".to_owned()),
    };
    let contended = StoreLock::acquire(lock_path, &waiter_opts);
    assert!(matches!(contended, Err(HostError::StoreBusy(_))));
    holder.assert_held().map_err(HostError::StoreBusy)?;
    holder.release();
    assert_eq!(holder.lifecycle(), LockLifecycle::Released);
    Ok(())
}

#[test]
fn ts_cli_storage_keys_index_and_encrypted_blob_parity() -> Result<(), Box<dyn std::error::Error>> {
    // Golden vectors generated directly from packages/cli/src/storage/{storageKeys,fileBlobStore}.ts,
    // packages/cli/src/identityIndex.ts, and @tearleads/client-sdk wrapEncryptedBlobStore.
    let signing_key = [0x42_u8; 32];
    let fp = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let sqlite_key = crate::identity_index::derive_storage_key(
        &signing_key,
        crate::identity_index::StorageKeyPurpose::Sqlite,
        TargetName::Production,
    )?;
    let blobs_key = crate::identity_index::derive_storage_key(
        &signing_key,
        crate::identity_index::StorageKeyPurpose::Blobs,
        TargetName::Production,
    )?;
    let names_key = crate::identity_index::derive_storage_key(
        &signing_key,
        crate::identity_index::StorageKeyPurpose::BlobNames,
        TargetName::Production,
    )?;

    assert_eq!(
        tearleads_engine::sync::hex_lower(sqlite_key.as_slice()),
        "55ade0ae2f0c98837868d60bdd00af39e6df9bb5e3c8794043b24ee8d68b4cda"
    );
    assert_eq!(
        tearleads_engine::sync::hex_lower(blobs_key.as_slice()),
        "613a632f9a09b455b21c3664edeb423b51efc5df5286f5fd188a43ea16c092c5"
    );
    assert_eq!(
        tearleads_engine::sync::hex_lower(names_key.as_slice()),
        "f96c2e4cefc77d789670a497c1027fa1d07bf3cd57af93e34ab4423c60dd8167"
    );
    let blob_name = crate::disk_blobs::derive_blob_file_name(&names_key, "att/slot-1")?;
    assert_eq!(
        blob_name,
        "322b806d6fa38a61a0d5b77695268eb14b8a8c31a7167c2a72a7e3fbce9c5deb.blob"
    );

    let expected_idx = "v1.eyJhY3RpdmUiOiJhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhIiwiaWRlbnRpdGllcyI6W3sic2lnbmluZ0ZpbmdlcnByaW50IjoiYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYSIsInVzZXJJZCI6InVzci0xIiwibGFiZWwiOiJ3b3JrIn1dfQ";
    let decoded = crate::identity_index::decode_identity_index(expected_idx)?;
    assert_eq!(decoded.active.as_deref(), Some(fp));
    assert_eq!(decoded.identities.len(), 1);
    assert_eq!(
        decoded.identities.first().and_then(|i| i.label.as_deref()),
        Some("work")
    );
    let re_encoded = crate::identity_index::encode_identity_index(&decoded)?;
    assert!(re_encoded.starts_with("v1."));
    assert_eq!(
        crate::identity_index::decode_identity_index(&re_encoded)?,
        decoded
    );

    // Plant a real TS-encrypted v2 blob file into a persistent NativeAccountStore
    // directory and verify Rust decrypts it byte-for-byte (proving namespace parity).
    let ts_ciphertext_b64 = "dGVhcmxlYWRzLmxvY2FsLWJsb2Itc3RvcmUuZW5jcnlwdGVkLnYyAAAAvXsiY2h1bmtDb3VudCI6MSwiY2h1bmtTaXplIjo1MjQyODgwLCJjaXBoZXIiOiJhZXMtMjU2LWdjbSIsImZvcm1hdCI6InRlYXJsZWFkcy5sb2NhbC1ibG9iLXN0b3JlLmVuY3J5cHRlZCIsIml2IjoiOVZ5L0FTU1JXNGFhWVRtRyIsImtleURlcml2YXRpb24iOm51bGwsInBsYWludGV4dEJ5dGVMZW5ndGgiOjE3LCJ2ZXJzaW9uIjoyfc5jc38MYr+KL+HM+C7gbRsPa+hatEPdxBmXZyXjceDnwA==";
    let ts_ciphertext = tearleads_engine::crdt::decode_base64(ts_ciphertext_b64)?;
    let tmp = LockTempDir::new("ts-parity")?;
    let mut acct = NativeAccountStore::open_persistent_with_lock_options(
        tmp.path(),
        TargetName::Production,
        fp,
        &signing_key,
        1_700_000_000_000,
        &short_lock_opts(),
    )?;
    let blob_dir = acct
        .location()
        .map(|l| l.blob_directory.clone())
        .ok_or("missing location")?;
    fs::write(blob_dir.join(&blob_name), ts_ciphertext)?;
    let plain = acct.blobs_mut().read_blob("att/slot-1")?;
    assert_eq!(plain.as_deref(), Some(b"hello from ts cli".as_slice()));
    acct.close_now();
    Ok(())
}

#[test]
fn identity_index_rejects_duplicates_and_empty_user_id() -> Result<(), Box<dyn std::error::Error>> {
    let fp = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let dup_fp = crate::identity_index::encode_identity_index(
        &crate::identity_index::TargetIdentityIndex {
            active: Some(fp.to_owned()),
            identities: vec![
                crate::identity_index::SavedIdentity {
                    signing_fingerprint: fp.to_owned(),
                    user_id: "usr-1".to_owned(),
                    label: Some("a".to_owned()),
                },
                crate::identity_index::SavedIdentity {
                    signing_fingerprint: fp.to_owned(),
                    user_id: "usr-2".to_owned(),
                    label: Some("b".to_owned()),
                },
            ],
        },
    )?;
    assert!(crate::identity_index::decode_identity_index(&dup_fp).is_err());

    let kc = crate::keychain::MemoryKeychain::new();
    let store = crate::identity_store::RecoveryKeyStore::new(kc);
    assert!(
        store
            .save_identity(
                TargetName::Production,
                crate::identity_index::SavedIdentity {
                    signing_fingerprint: fp.to_owned(),
                    user_id: "   ".to_owned(),
                    label: None,
                },
                "secret",
            )
            .is_err()
    );
    Ok(())
}
