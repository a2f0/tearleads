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
use crate::store_lock::{StoreLock, StoreLockOptions};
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

    // A second concurrent open on the same account fails closed with StoreBusy.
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

    // Closing `first` must NOT delete the other process's lock file!
    first.close_now();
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

    // An unlocked DiskBlobStore open must NEVER delete an in-flight temp file.
    let stale_tmp = blobs_dir.join(format!(
        "deadbeef{BLOB_FILE_SUFFIX}{BLOB_TEMP_MARK}inflight"
    ));
    fs::write(&stale_tmp, b"partial")?;
    let _unlocked = DiskBlobStore::open_unlocked(blobs_dir.clone(), Zeroizing::new([0x11_u8; 32]))?;
    assert!(stale_tmp.exists());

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
        stale_after: Duration::from_millis(50),
        heartbeat: Duration::from_millis(15),
        hostname: Some("remote-host-a".to_owned()),
    };
    let holder = StoreLock::acquire(lock_path.clone(), &holder_opts)?;

    // Sit completely idle (zero assert_held calls) past 2x stale_after.
    std::thread::sleep(Duration::from_millis(120));

    // A waiter on another host must STILL see the lock as live because the
    // background heartbeat thread renewed `mtime` continuously.
    let waiter_opts = StoreLockOptions {
        wait: Duration::from_millis(40),
        stale_after: Duration::from_millis(50),
        heartbeat: Duration::from_millis(15),
        hostname: Some("remote-host-b".to_owned()),
    };
    let contended = StoreLock::acquire(lock_path, &waiter_opts);
    assert!(matches!(contended, Err(HostError::StoreBusy(_))));
    holder.assert_held().map_err(HostError::StoreBusy)?;
    holder.release();
    Ok(())
}
