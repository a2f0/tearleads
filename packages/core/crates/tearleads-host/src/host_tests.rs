use std::fs;
use std::path::{Path, PathBuf};

use tearleads_client::ports::{ClockPort, RngPort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_engine::blobs::BlobStorePort;
use zeroize::Zeroizing;

use crate::account_store::NativeAccountStore;
use crate::clock_rng::{NativeClock, NativeRng, format_utc_iso_ms};
use crate::disk_blobs::{
    BLOB_FILE_SUFFIX, BLOB_TEMP_MARK, DiskBlobStore, derive_blob_file_name,
    open_encrypted_disk_blob_store,
};
use crate::disk_paths::{
    DataDirEnv, clear_target_stores, ensure_store_directories, inspect_store, list_stores,
    resolve_data_dir_with_env, store_location,
};
use crate::error::HostError;
use crate::identity_index::{
    SavedIdentity, StorageKeyPurpose, decode_identity_index, derive_storage_key,
    encode_identity_index, normalize_identity_label,
};
use crate::identity_store::{IDENTITIES_SERVICE, RecoveryKeyStore};
use crate::keychain::{KeychainBackend, MemoryKeychain};
use crate::targets::{TargetName, is_signing_fingerprint, validate_api_origin};

const FP_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FP_B: &str = "aaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FP_C: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, std::io::Error> {
        let mut rand = [0_u8; 8];
        let _ = getrandom::fill(&mut rand);
        let hex = tearleads_engine::sync::hex_lower(&rand);
        let path = std::env::temp_dir().join(format!("tearleads-host-{prefix}-{hex}"));
        fs::create_dir_all(&path)?;
        Ok(Self(path))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn target_and_origin_validation_enforces_https_except_loopback() {
    assert_eq!(
        TargetName::parse("production").ok(),
        Some(TargetName::Production)
    );
    assert_eq!(TargetName::parse("staging").ok(), Some(TargetName::Staging));
    assert_eq!(
        TargetName::parse("development").ok(),
        Some(TargetName::Development)
    );
    assert!(TargetName::parse("prod").is_err());

    assert!(is_signing_fingerprint(FP_A));
    assert!(!is_signing_fingerprint("AAAA"));
    assert!(!is_signing_fingerprint(&FP_A.to_ascii_uppercase()));

    assert_eq!(
        validate_api_origin("https://api.tearleads.com/")
            .ok()
            .as_deref(),
        Some("https://api.tearleads.com")
    );
    assert_eq!(
        validate_api_origin("http://localhost:3001").ok().as_deref(),
        Some("http://localhost:3001")
    );
    assert_eq!(
        validate_api_origin("http://127.0.0.1:8080").ok().as_deref(),
        Some("http://127.0.0.1:8080")
    );
    assert_eq!(
        validate_api_origin("http://[::1]:3001").ok().as_deref(),
        Some("http://[::1]:3001")
    );
    assert!(validate_api_origin("http://api.tearleads.com").is_err());
    assert!(validate_api_origin("https://user:pass@api.tearleads.com").is_err());
    assert!(validate_api_origin("https://api.tearleads.com/v1").is_err());
    assert!(validate_api_origin("https://api.tearleads.com:0").is_err());
}

#[test]
fn clock_formatting_and_rng_produce_valid_values() -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(format_utc_iso_ms(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(
        format_utc_iso_ms(1_709_164_800_123),
        "2024-02-29T00:00:00.123Z"
    );
    let now = NativeClock.now_ms();
    assert!(now > 1_700_000_000_000);
    assert!(NativeClock.now_iso().ends_with('Z'));

    let mut rng = NativeRng;
    let mut bytes = [0_u8; 32];
    rng.fill_bytes(&mut bytes)?;
    assert_ne!(bytes, [0_u8; 32]);
    Ok(())
}

#[test]
fn storage_key_derivation_separates_purposes_and_targets() -> Result<(), HostError> {
    let signing_key = [0x42_u8; 32];
    let k_sqlite_prod = derive_storage_key(
        &signing_key,
        StorageKeyPurpose::Sqlite,
        TargetName::Production,
    )?;
    let k_blobs_prod = derive_storage_key(
        &signing_key,
        StorageKeyPurpose::Blobs,
        TargetName::Production,
    )?;
    let k_names_prod = derive_storage_key(
        &signing_key,
        StorageKeyPurpose::BlobNames,
        TargetName::Production,
    )?;
    let k_sqlite_staging =
        derive_storage_key(&signing_key, StorageKeyPurpose::Sqlite, TargetName::Staging)?;

    assert_ne!(&*k_sqlite_prod, &*k_blobs_prod);
    assert_ne!(&*k_blobs_prod, &*k_names_prod);
    assert_ne!(&*k_sqlite_prod, &*k_sqlite_staging);

    // Determinism across repeated calls.
    let again = derive_storage_key(
        &signing_key,
        StorageKeyPurpose::Sqlite,
        TargetName::Production,
    )?;
    assert_eq!(&*k_sqlite_prod, &*again);
    Ok(())
}

#[test]
fn recovery_key_store_multi_identity_lifecycle_and_redaction() -> Result<(), HostError> {
    let kc = MemoryKeychain::new();
    let store = RecoveryKeyStore::new(kc.clone());

    assert!(normalize_identity_label("").is_err());
    assert!(normalize_identity_label("bad\nlabel").is_err());
    assert!(normalize_identity_label(FP_A).is_err());
    assert_eq!(normalize_identity_label("  work  ")?, "work");

    let idx1 = store.save_identity(
        TargetName::Production,
        SavedIdentity {
            signing_fingerprint: FP_A.to_owned(),
            user_id: "usr-a".to_owned(),
            label: Some("work".to_owned()),
        },
        "secret-recovery-a",
    )?;
    assert_eq!(idx1.active.as_deref(), Some(FP_A));
    assert_eq!(idx1.identities.len(), 1);

    // Duplicate label on different identity must be rejected.
    assert!(
        store
            .save_identity(
                TargetName::Production,
                SavedIdentity {
                    signing_fingerprint: FP_B.to_owned(),
                    user_id: "usr-b".to_owned(),
                    label: Some("work".to_owned()),
                },
                "secret-recovery-b",
            )
            .is_err()
    );

    let _ = store.save_identity(
        TargetName::Production,
        SavedIdentity {
            signing_fingerprint: FP_B.to_owned(),
            user_id: "usr-b".to_owned(),
            label: Some("personal".to_owned()),
        },
        "secret-recovery-b",
    )?;

    // Ambiguous 4-char prefix ("aaaa") fails; longer unique prefix ("aaaab") and label succeed.
    assert!(
        store
            .resolve_identity(TargetName::Production, Some("aaaa"))
            .is_err()
    );
    assert_eq!(
        store
            .resolve_identity(TargetName::Production, Some("aaaab"))?
            .user_id,
        "usr-b"
    );
    assert_eq!(
        store
            .resolve_identity(TargetName::Production, Some("work"))?
            .user_id,
        "usr-a"
    );

    let switched = store.switch_active(TargetName::Production, "work")?;
    assert_eq!(switched.signing_fingerprint, FP_A);
    assert_eq!(
        store
            .resolve_identity(TargetName::Production, None)?
            .signing_fingerprint,
        FP_A
    );

    let secret = store.read_recovery_key(TargetName::Production, FP_A)?;
    assert_eq!(
        secret.as_deref().map(String::as_str),
        Some("secret-recovery-a")
    );

    // Debug output must never leak stored secrets.
    let dbg = format!("{kc:?} {store:?}");
    assert!(!dbg.contains("secret-recovery-a"));
    assert!(!dbg.contains("secret-recovery-b"));

    // Encode/decode roundtrip check.
    let encoded = encode_identity_index(&store.read_index(TargetName::Production)?)?;
    assert!(encoded.starts_with("v1."));
    assert_eq!(decode_identity_index(&encoded)?.identities.len(), 2);

    // Removing active identity falls back to remaining identity.
    assert!(store.remove_identity(TargetName::Production, FP_A)?);
    assert_eq!(
        store.read_index(TargetName::Production)?.active.as_deref(),
        Some(FP_B)
    );
    assert_eq!(store.remove_all(TargetName::Production)?, 1);
    assert_eq!(
        store.read_index(TargetName::Production)?.identities.len(),
        0
    );

    // Keychain invalid empty labels rejected.
    assert!(kc.get("", "acct").is_err());
    assert!(kc.set("svc", "bad\0acct", b"x").is_err());
    Ok(())
}

#[test]
fn recovery_key_store_fails_closed_on_corrupt_index() -> Result<(), HostError> {
    let kc = MemoryKeychain::new();
    let store = RecoveryKeyStore::new(kc.clone());
    kc.set(
        "com.tearleads.cli.recovery-key",
        &format!("staging:{FP_A}"),
        b"keep-me",
    )?;
    kc.set(IDENTITIES_SERVICE, "staging", b"corrupt-index")?;
    assert!(store.remove_all(TargetName::Staging).is_err());
    assert!(store.remove_identity(TargetName::Staging, FP_A).is_err());
    assert!(kc.get(IDENTITIES_SERVICE, "staging")?.is_some());
    assert_eq!(
        store
            .read_recovery_key(TargetName::Staging, FP_A)?
            .as_deref()
            .map(String::as_str),
        Some("keep-me")
    );
    Ok(())
}

#[test]
fn data_dir_resolution_store_inventory_and_symlink_refusal()
-> Result<(), Box<dyn std::error::Error>> {
    let mac = resolve_data_dir_with_env(&DataDirEnv {
        tearleads_data_dir: None,
        xdg_data_home: None,
        home_dir: Some(PathBuf::from("/Users/alice")),
        os: "macos".to_owned(),
    })?;
    assert_eq!(
        mac,
        PathBuf::from("/Users/alice/Library/Application Support/tearleads/cli")
    );

    let linux_xdg = resolve_data_dir_with_env(&DataDirEnv {
        tearleads_data_dir: None,
        xdg_data_home: Some("/var/xdg".to_owned()),
        home_dir: Some(PathBuf::from("/home/alice")),
        os: "linux".to_owned(),
    })?;
    assert_eq!(linux_xdg, PathBuf::from("/var/xdg/tearleads/cli"));

    // Relative TEARLEADS_DATA_DIR is rejected; relative XDG_DATA_HOME is ignored.
    assert!(
        resolve_data_dir_with_env(&DataDirEnv {
            tearleads_data_dir: Some("relative/path".to_owned()),
            xdg_data_home: None,
            home_dir: Some(PathBuf::from("/home/alice")),
            os: "linux".to_owned(),
        })
        .is_err()
    );
    let linux_rel_xdg = resolve_data_dir_with_env(&DataDirEnv {
        tearleads_data_dir: None,
        xdg_data_home: Some("relative/xdg".to_owned()),
        home_dir: Some(PathBuf::from("/home/alice")),
        os: "linux".to_owned(),
    })?;
    assert_eq!(
        linux_rel_xdg,
        PathBuf::from("/home/alice/.local/share/tearleads/cli")
    );

    let tmp = TempDirGuard::new("paths")?;
    let loc_a = store_location(tmp.path(), TargetName::Development, FP_A)?;
    let loc_c = store_location(tmp.path(), TargetName::Development, FP_C)?;
    ensure_store_directories(tmp.path(), TargetName::Development, &loc_a)?;
    ensure_store_directories(tmp.path(), TargetName::Development, &loc_c)?;

    let listed = list_stores(tmp.path(), TargetName::Development)?;
    assert_eq!(listed.len(), 2);
    assert_eq!(
        listed.first().map(|l| l.signing_fingerprint.as_str()),
        Some(FP_A)
    );

    fs::write(&loc_a.database_file, b"sqlite-bytes")?;
    fs::write(loc_a.blob_directory.join("abc.blob"), b"12345")?;
    let inv = inspect_store(&loc_a)?;
    assert_eq!(inv.database_bytes, 12);
    assert_eq!(inv.blob_count, 1);
    assert_eq!(inv.blob_bytes, 5);
    assert_eq!(inv.total_bytes, 17);

    assert_eq!(clear_target_stores(tmp.path(), TargetName::Development)?, 2);
    assert_eq!(list_stores(tmp.path(), TargetName::Development)?.len(), 0);

    #[cfg(unix)]
    {
        let decoy = tmp.path().join("decoy");
        fs::create_dir_all(&decoy)?;
        let link = tmp.path().join("staging");
        std::os::unix::fs::symlink(&decoy, &link)?;
        assert!(list_stores(tmp.path(), TargetName::Staging).is_err());
    }
    Ok(())
}

#[test]
fn disk_blob_store_roundtrip_tamper_and_symlink_refusal() -> Result<(), Box<dyn std::error::Error>>
{
    let tmp = TempDirGuard::new("blobs")?;
    let blobs_dir = tmp.path().join("raw-blobs");
    fs::create_dir_all(&blobs_dir)?;
    let name_key = Zeroizing::new([0x11_u8; 32]);
    let enc_key = Zeroizing::new([0x22_u8; 32]);

    // Stale crashed temp file must be cleaned up on lock-guarded open.
    let stale_tmp = blobs_dir.join(format!(
        "deadbeef{BLOB_FILE_SUFFIX}{BLOB_TEMP_MARK}leftover"
    ));
    fs::write(&stale_tmp, b"partial")?;
    let allow_guard: tearleads_sqlite::WriteGuard = std::sync::Arc::new(|| Ok(()));
    let mut enc_store = open_encrypted_disk_blob_store(
        blobs_dir.clone(),
        "test-ns",
        enc_key,
        name_key.clone(),
        allow_guard,
    )?;
    assert!(!stale_tmp.exists());

    enc_store.write_blob("att/slot-1", b"confidential attachment")?;
    assert_eq!(
        enc_store.read_blob("att/slot-1")?.as_deref(),
        Some(b"confidential attachment".as_slice())
    );
    let opaque_name = derive_blob_file_name(&name_key, "att/slot-1")?;
    let raw_path = blobs_dir.join(&opaque_name);
    let raw_bytes = fs::read(&raw_path)?;
    assert!(!raw_bytes.windows(12).any(|w| w == b"confidential"));

    // Bit flip on disk must fail AEAD authentication.
    let mut tampered = raw_bytes;
    if let Some(last) = tampered.last_mut() {
        *last ^= 0xff;
    }
    fs::write(&raw_path, tampered)?;
    assert!(enc_store.read_blob("att/slot-1").is_err());
    enc_store.delete_blob("att/slot-1")?;
    assert!(enc_store.read_blob("att/slot-1")?.is_none());

    #[cfg(unix)]
    {
        let decoy = tmp.path().join("outside.txt");
        fs::write(&decoy, b"outside")?;
        let sym_name = derive_blob_file_name(&name_key, "symlink-key")?;
        std::os::unix::fs::symlink(&decoy, blobs_dir.join(&sym_name))?;
        let mut raw_store = DiskBlobStore::open_readonly(blobs_dir, name_key)?;
        assert!(raw_store.read_blob("symlink-key").is_err());
        assert!(raw_store.write_blob("symlink-key", b"x").is_err());
        assert!(raw_store.delete_blob("symlink-key").is_err());
        // Read-only DiskBlobStore refuses mutations even on non-symlink keys.
        assert!(raw_store.write_blob("normal-key", b"x").is_err());
        assert!(raw_store.delete_blob("normal-key").is_err());
    }
    Ok(())
}

#[test]
fn persistent_and_ephemeral_account_store_roundtrip_and_wrong_key_refusal()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TempDirGuard::new("account")?;
    let signing_key = [0x99_u8; 32];
    {
        let mut acct = NativeAccountStore::open_persistent(
            tmp.path(),
            TargetName::Production,
            FP_A,
            &signing_key,
            1_700_000_000_000,
        )?;
        upsert_container(
            acct.db_mut(),
            &ContainerRecord {
                id: "ctr-root".to_owned(),
                organization_id: "org-1".to_owned(),
                parent_id: None,
                metadata_document_id: None,
                system_slot: None,
                display_name: Some("Workspace".to_owned()),
                icon: None,
                effective_access_level: "admin".to_owned(),
                root_lane_member: true,
                local_created_at: "2026-01-01T00:00:00.000Z".to_owned(),
                local_updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
                server_created_at: None,
                server_updated_at: None,
            },
        )?;
        acct.blobs_mut().write_blob("k1", b"blob-payload")?;
        acct.close_now();
    }

    // Wrong signing key must fail to open ChaCha20 SQLite file.
    let wrong_key = [0x88_u8; 32];
    assert!(
        NativeAccountStore::open_persistent(
            tmp.path(),
            TargetName::Production,
            FP_A,
            &wrong_key,
            1_700_000_000_000,
        )
        .is_err()
    );

    // Correct key reopens cleanly and recovers both SQLite + encrypted blobs.
    let mut reopened = NativeAccountStore::open_persistent(
        tmp.path(),
        TargetName::Production,
        FP_A,
        &signing_key,
        1_700_000_000_000,
    )?;
    assert_eq!(
        get_container(reopened.db_mut(), "ctr-root")?
            .and_then(|c| c.display_name)
            .as_deref(),
        Some("Workspace")
    );
    assert_eq!(
        reopened.blobs_mut().read_blob("k1")?.as_deref(),
        Some(b"blob-payload".as_slice())
    );
    reopened.close_now();

    // Ephemeral store works with zero disk footprint.
    let mut eph =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP_B, 1_700_000_000_000)?;
    assert!(eph.location().is_none());
    eph.blobs_mut().write_blob("ephem", b"mem")?;
    assert_eq!(
        eph.blobs_mut().read_blob("ephem")?.as_deref(),
        Some(b"mem".as_slice())
    );
    Ok(())
}
