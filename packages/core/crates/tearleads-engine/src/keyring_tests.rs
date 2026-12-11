//! Unit and cross-format TypeScript <-> Rust interoperability tests for
//! [`crate::keyring`].

use tearleads_client::ports::{
    ClockPort, KeyringManifestStorePort, LocalKeyringManifest, LocalKeyringScope,
    LocalSecretContext, PortError, RngPort, WrappedLocalSecretEnvelope, WrappingKeyPort,
};
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::blobs::PureRustBulkCrypto;
use crate::keyring::{
    KeyringError, LocalKeyring, MemoryKeyringManifestStore, MemoryWrappingKeyPort,
    PIN_CODE_PROVIDER, PURPOSE_ACCOUNT_ROOT, PURPOSE_BLOB_STORE, PURPOSE_IDENTITY_PERSISTENCE,
    PURPOSE_SQLITE, PinCodeWrappingKeyPort, canonical_secret_context, decode_sqlite_key,
    derive_local_secret_key, format_unix_ms_iso8601, is_pin_code_wrapped_envelope,
    local_secret_context, parse_manifest, scope_key, serialize_manifest, wrapping_key_scope_hash,
};

#[derive(Debug, Clone)]
struct DeterministicRng(u8);

impl RngPort for DeterministicRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for byte in dest {
            self.0 = self.0.wrapping_add(17);
            *byte = self.0;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy)]
struct FixedClock(u64);

impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        self.0
    }
}

fn sample_scope() -> LocalKeyringScope {
    LocalKeyringScope {
        namespace: "tearleads.local-identity:default".to_owned(),
        account_id: Some("user-42".to_owned()),
        signing_fingerprint: Some("abc123fingerprint".to_owned()),
    }
}

#[test]
fn format_unix_ms_iso8601_matches_js_date_to_iso_string() {
    assert_eq!(format_unix_ms_iso8601(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(
        format_unix_ms_iso8601(1_700_000_000_123),
        "2023-11-14T22:13:20.123Z"
    );
    assert_eq!(
        format_unix_ms_iso8601(1_768_480_496_789),
        "2026-01-15T12:34:56.789Z"
    );
}

#[test]
fn cross_format_vectors_match_typescript_client_sdk_byte_for_byte() {
    let scope = sample_scope();
    let mut root_key = [0_u8; 32];
    for (idx, slot) in root_key.iter_mut().enumerate() {
        *slot = u8::try_from((idx * 7 + 3) & 0xff).unwrap();
    }
    let mut wrap_key = [0_u8; 32];
    for (idx, slot) in wrap_key.iter_mut().enumerate() {
        *slot = u8::try_from((idx * 11 + 5) & 0xff).unwrap();
    }

    assert_eq!(
        scope_key(&scope).unwrap(),
        r#"["tearleads.local-identity:default","user-42","abc123fingerprint"]"#
    );
    let expected_hash = "709086f343d3a5f10993b132259165d4145ed9f23e89ac59be14e137c4d91734";
    assert_eq!(wrapping_key_scope_hash(&scope).unwrap(), expected_hash);

    let ctx = local_secret_context(&scope, PURPOSE_ACCOUNT_ROOT).unwrap();
    assert_eq!(
        canonical_secret_context(&ctx).unwrap(),
        r#"{"purpose":"account-root","scope":{"accountId":"user-42","namespace":"tearleads.local-identity:default","signingFingerprint":"abc123fingerprint"}}"#
    );

    // HKDF-SHA256 derived keys must match TypeScript WebCrypto byte-for-byte.
    let sqlite = derive_local_secret_key(&root_key, &scope, PURPOSE_SQLITE).unwrap();
    let blob = derive_local_secret_key(&root_key, &scope, PURPOSE_BLOB_STORE).unwrap();
    let ident = derive_local_secret_key(&root_key, &scope, PURPOSE_IDENTITY_PERSISTENCE).unwrap();
    assert_eq!(
        encode_canonical_base64(sqlite.as_slice()),
        "W/dGUVuf4MB9MCtLZCxqB4olcrLYxuYhPRHr1pi9wY8="
    );
    assert_eq!(
        encode_lower_hex(blob.as_slice()),
        "101485737f6d492a93a6c76ee3847b30fb08ab0db6cf853ed920e00039c12429"
    );
    assert_eq!(
        encode_lower_hex(ident.as_slice()),
        "09c564b90799176dd62507927f042fee2011ff611791346ad198a42a717a2405"
    );

    // Unwrap a real TypeScript-produced PIN-wrapped manifest in Rust.
    let ts_pin_manifest_json = r#"{"createdAt":"2026-01-15T12:34:56.789Z","format":"tearleads.local-keyring.manifest","rootKeyEnvelope":{"algorithm":"pin-code-pbkdf2-sha256-aes-256-gcm","ciphertext":"1Fx/PZ+h7W5flxvLqW/WVlRei9Ze/QenE9idwuhIS3ZrlSJUnijZhxCpBmmjuBgvwhrgNV1Hkshb2P41niKP1h+1yLgFqRWY4fSJujUD8vEbMX3YHxO8hK8GMJyYs/Zps74PtNCLcVLcGHzKuj1Bvdh8Qr+v8wBmrUa0PtN5UbuIiEyTafKuNGGd52Km6HXF9jrtuJAr/4+z8lLIJl8lkIdzN6W4a2JrgWSpsBL/TgnZgIzMUZh8uIlfuvviH8hvMq4KjtQ7b0HoaXgVL+rrCeTCTwF/mta23NZY1Lqhjh55lJ8SlEz3G32QQASf/LnK8axO9o2Noo+YCAgK0efeCrIVUkmlK+0ToCDyxvpNukrlJql3qOdN6vpwtW9wCgQKWsM8sjoAdiQGNM1dVXSacpxDIWfrMw+v0MBffSO0X67i1fW4tM2AhYM12pkkfb3rWXz5+wDLIOwsM+RtVVLJu48CEjhDCVg8raPE/OIyZhy0MF7YmqdApQZRXpvOunFmRNBAk+1PZOFetcFHJTSyTyIfbHuUxNl2eN45AfDhyavRPGdI1zZrwLWP+Qgjwruj/JR94ZEgWt454vxF5Ki90NqIUeK+R99urX99Dhb/Le7Gcs3+uG8FK1D1LHbcWk+NQAcqF1k++UNYKLhs5yKCPGMAWA==","context":{"purpose":"account-root","scope":{"accountId":"user-42","namespace":"tearleads.local-identity:default","signingFingerprint":"abc123fingerprint"}},"format":"tearleads.wrapped-local-secret","iv":"WlAlcBWxT0TzvyHE","keyId":"pin-code:eyJmb3JtYXQiOiJ0ZWFybGVhZHMubG9jYWwta2V5cmluZy5waW4tY29kZS13cmFwcGluZy1rZXkiLCJpbm5lcktleUlkIjoibWVtb3J5OjcwOTA4NmYzNDNkM2E1ZjEwOTkzYjEzMjI1OTE2NWQ0MTQ1ZWQ5ZjIzZTg5YWM1OWJlMTRlMTM3YzRkOTE3MzQiLCJpbm5lclByb3ZpZGVyIjoibWVtb3J5IiwiaXRlcmF0aW9ucyI6MTAwMCwia2RmIjoicGJrZGYyLXNoYTI1NiIsInNhbHQiOiJiMHV4QnlXUmZzT25uNDQ4MTMxbzZnPT0iLCJ2ZXJzaW9uIjoxfQ==","provider":"pin-code","version":1,"wrappedAt":"2026-12-10T22:44:39.643Z"},"scope":{"accountId":"user-42","namespace":"tearleads.local-identity:default","signingFingerprint":"abc123fingerprint"},"updatedAt":"2026-01-15T12:34:56.789Z","version":1}"#;
    let parsed_manifest = parse_manifest(ts_pin_manifest_json).unwrap();
    assert!(is_pin_code_wrapped_envelope(
        &parsed_manifest.root_key_envelope
    ));
    assert_eq!(
        serialize_manifest(&parsed_manifest).unwrap(),
        ts_pin_manifest_json
    );

    let mut inner =
        MemoryWrappingKeyPort::new(PureRustBulkCrypto, DeterministicRng(1), FixedClock(0));
    inner.insert_key(format!("memory:{expected_hash}"), wrap_key);
    let mut store = MemoryKeyringManifestStore::new();
    store.save_manifest(&parsed_manifest).unwrap();

    // Wrong PIN fails cleanly.
    let wrong_pin = PinCodeWrappingKeyPort::with_options(
        MemoryWrappingKeyPort::new(PureRustBulkCrypto, DeterministicRng(2), FixedClock(0)),
        PureRustBulkCrypto,
        DeterministicRng(3),
        FixedClock(0),
        "111111",
        1000,
        PIN_CODE_PROVIDER,
    )
    .unwrap();
    let mut wrong_keyring =
        LocalKeyring::new(wrong_pin, store.clone(), DeterministicRng(4), FixedClock(0));
    assert!(matches!(
        wrong_keyring.load_session(&scope),
        Err(KeyringError::Port(PortError::CryptoFailed(_)))
    ));

    // Correct PIN unwraps inner envelope and yields byte-identical derived keys.
    let pin_ks = PinCodeWrappingKeyPort::with_options(
        inner,
        PureRustBulkCrypto,
        DeterministicRng(5),
        FixedClock(0),
        "824913",
        1000,
        PIN_CODE_PROVIDER,
    )
    .unwrap();
    let mut keyring = LocalKeyring::new(pin_ks, store, DeterministicRng(6), FixedClock(0));
    let session = keyring.load_session(&scope).unwrap().unwrap();
    assert_eq!(
        session.sqlite_key(),
        "W/dGUVuf4MB9MCtLZCxqB4olcrLYxuYhPRHr1pi9wY8="
    );
    assert_eq!(
        decode_sqlite_key(session.sqlite_key()).unwrap().as_slice(),
        sqlite.as_slice()
    );
    assert_eq!(session.blob_store_key(), &*blob);
    assert_eq!(session.identity_persistence_key(), &*ident);
}

#[test]
fn local_keyring_roundtrip_rewrap_pin_lock_and_delete() {
    let scope = sample_scope();
    let keystore = MemoryWrappingKeyPort::new(
        PureRustBulkCrypto,
        DeterministicRng(10),
        FixedClock(1_700_000_000_000),
    );
    let manifest_store = MemoryKeyringManifestStore::new();
    let mut keyring = LocalKeyring::new(
        keystore,
        manifest_store,
        DeterministicRng(20),
        FixedClock(1_700_000_000_000),
    );

    assert!(keyring.load_session(&scope).unwrap().is_none());
    let created = keyring.get_or_create_session(&scope).unwrap();
    let reopened = keyring.load_session(&scope).unwrap().unwrap();
    assert_eq!(created.sqlite_key(), reopened.sqlite_key());
    assert_eq!(created.blob_store_key(), reopened.blob_store_key());
    assert_eq!(
        created.identity_persistence_key(),
        reopened.identity_persistence_key()
    );
    assert_eq!(
        created.derive_key("custom-purpose").unwrap(),
        reopened.derive_key("custom-purpose").unwrap()
    );
    assert_ne!(
        created.blob_store_key().as_slice(),
        decode_sqlite_key(created.sqlite_key()).unwrap().as_slice()
    );

    // Rewrap plain manifest under a PIN keystore composing over the same inner keystore.
    let inner_clone_store = keyring.manifest_store().clone();
    let inner_for_pin = {
        let mut ks = MemoryWrappingKeyPort::with_provider(
            "os-keychain",
            PureRustBulkCrypto,
            DeterministicRng(30),
            FixedClock(1_700_000_000_500),
        );
        let _ = ks.get_or_create_wrapping_key(&scope).unwrap();
        ks
    };
    let mut pin_target = PinCodeWrappingKeyPort::with_options(
        inner_for_pin,
        PureRustBulkCrypto,
        DeterministicRng(31),
        FixedClock(1_700_000_000_500),
        "824913",
        1000,
        PIN_CODE_PROVIDER,
    )
    .unwrap();
    assert!(keyring.rewrap_manifest(&scope, &mut pin_target).unwrap());
    let updated_manifest = keyring
        .manifest_store()
        .load_manifest(&scope)
        .unwrap()
        .unwrap();
    assert!(is_pin_code_wrapped_envelope(
        &updated_manifest.root_key_envelope
    ));

    // Plain keystore can no longer unwrap the PIN-wrapped manifest.
    assert!(keyring.load_session(&scope).is_err());

    // PIN keystore unwraps and preserves all derived keys.
    let updated_store = keyring.manifest_store().clone();
    let mut pin_keyring = LocalKeyring::new(
        pin_target,
        updated_store,
        DeterministicRng(40),
        FixedClock(1_700_000_001_000),
    );
    let pin_session = pin_keyring.load_session(&scope).unwrap().unwrap();
    assert_eq!(pin_session.sqlite_key(), created.sqlite_key());
    assert_eq!(pin_session.blob_store_key(), created.blob_store_key());

    // Delete removes both manifest and wrapping key.
    pin_keyring.delete_session(&scope).unwrap();
    assert!(pin_keyring.load_session(&scope).unwrap().is_none());
    let old_manifest = inner_clone_store.load_manifest(&scope).unwrap().unwrap();
    let ctx = local_secret_context(&scope, PURPOSE_ACCOUNT_ROOT).unwrap();
    assert!(
        pin_keyring
            .keystore_mut()
            .unwrap_secret(&ctx, &old_manifest.root_key_envelope)
            .is_err()
    );
}

#[test]
fn rejects_tampered_context_provider_and_excessive_pin_iterations() {
    let scope = sample_scope();
    let mut inner =
        MemoryWrappingKeyPort::new(PureRustBulkCrypto, DeterministicRng(50), FixedClock(1000));
    let handle = inner.get_or_create_wrapping_key(&scope).unwrap();
    let ctx = local_secret_context(&scope, PURPOSE_ACCOUNT_ROOT).unwrap();
    let envelope = inner.wrap_secret(&handle, &ctx, &[0x42_u8; 32]).unwrap();

    // Tampered purpose fails context validation.
    let wrong_ctx = LocalSecretContext {
        purpose: PURPOSE_SQLITE.to_owned(),
        scope: scope.clone(),
    };
    assert!(inner.unwrap_secret(&wrong_ctx, &envelope).is_err());

    // Tampered provider fails provider check.
    let tampered_provider = WrappedLocalSecretEnvelope {
        provider: "other-provider".to_owned(),
        ..envelope.clone()
    };
    assert!(inner.unwrap_secret(&ctx, &tampered_provider).is_err());

    // Tampered manifest with non-account-root envelope fails validation.
    let bad_manifest = LocalKeyringManifest {
        format: "tearleads.local-keyring.manifest".to_owned(),
        version: 1,
        scope: scope.clone(),
        root_key_envelope: WrappedLocalSecretEnvelope {
            context: wrong_ctx,
            ..envelope
        },
        created_at: "2026-01-15T12:34:56.789Z".to_owned(),
        updated_at: "2026-01-15T12:34:56.789Z".to_owned(),
    };
    assert!(serialize_manifest(&bad_manifest).is_err());

    // Excessive KDF iteration count rejected before running PBKDF2.
    assert!(
        PinCodeWrappingKeyPort::with_options(
            inner,
            PureRustBulkCrypto,
            DeterministicRng(51),
            FixedClock(1000),
            "824913",
            50_000_000,
            PIN_CODE_PROVIDER,
        )
        .is_err()
    );
}
