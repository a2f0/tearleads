#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::create_document;
use crate::crdt::document_shape::{
    DocumentRowAttribution, initialize_document_kind, list_document_rows, set_document_text,
    to_projector_rows, upsert_document_row, write_structured_fields,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::projectors::{extract_document_search_projection, project_loro_document};
use crate::test_support::TempTestDir;

fn assert_env_file_redaction(conn: &mut NativeSqliteConnection, attr: &DocumentRowAttribution) {
    let env_doc = create_document(b"redact-env-file").unwrap();
    initialize_document_kind(&env_doc, "env_file").unwrap();
    set_document_text(&env_doc, "ENV_RAW_BODY_SECRET_TOKEN").unwrap();
    let mut env_fields = StringMap::new();
    env_fields.insert("fileName".to_owned(), Some(".env.staging".to_owned()));
    write_structured_fields(&env_doc, &env_fields).unwrap();
    let mut env_row = StringMap::new();
    env_row.insert("key".to_owned(), "PAYMENT_WEBHOOK_KEY".to_owned());
    env_row.insert("value".to_owned(), "ENV_ROW_VALUE_SECRET_98765".to_owned());
    upsert_document_row(&env_doc, "e1", &env_row, attr).unwrap();

    let env_state = project_loro_document(&env_doc);
    let env_rows = to_projector_rows(&list_document_rows(&env_doc));
    let env_search = extract_document_search_projection(&env_state, &[], &env_rows).unwrap();
    assert!(env_search.structured_text.contains("PAYMENT_WEBHOOK_KEY"));
    assert!(
        !env_search
            .structured_text
            .contains("ENV_ROW_VALUE_SECRET_98765")
    );
    assert!(!env_search.body_text.contains("ENV_RAW_BODY_SECRET_TOKEN"));

    materialize_document_projections(
        conn,
        &env_doc,
        &DocumentMaterializationInput {
            local_id: "doc-env",
            document_id: None,
            container_id: Some("ctr-sec"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-01-01T00:00:00Z",
        },
    )
    .unwrap();
    assert_eq!(
        search_documents_hybrid(conn, "PAYMENT_WEBHOOK_KEY", 10).unwrap(),
        vec!["doc-env"]
    );
    assert_eq!(
        search_documents_hybrid(conn, "ENV_ROW_VALUE_SECRET_98765", 10)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        search_documents_hybrid(conn, "ENV_RAW_BODY_SECRET_TOKEN", 10)
            .unwrap()
            .len(),
        0
    );
}

fn assert_passcode_redaction(conn: &mut NativeSqliteConnection, attr: &DocumentRowAttribution) {
    let pass_doc = create_document(b"redact-passcode").unwrap();
    initialize_document_kind(&pass_doc, "passcode").unwrap();
    let mut pass_fields = StringMap::new();
    pass_fields.insert("title".to_owned(), Some("Vault Entry".to_owned()));
    pass_fields.insert(
        "password".to_owned(),
        Some("PASS_PRIMARY_SECRET_111".to_owned()),
    );
    pass_fields.insert("otp".to_owned(), Some("PASS_TOTP_SECRET_222".to_owned()));
    write_structured_fields(&pass_doc, &pass_fields).unwrap();

    let mut protected_row = StringMap::new();
    protected_row.insert("name".to_owned(), "Recovery Seed".to_owned());
    protected_row.insert("value".to_owned(), "PROTECTED_ROW_SECRET_333".to_owned());
    protected_row.insert("protected".to_owned(), "true".to_owned());
    upsert_document_row(&pass_doc, "p-secret", &protected_row, attr).unwrap();

    let mut public_row = StringMap::new();
    public_row.insert("name".to_owned(), "Cluster Region".to_owned());
    public_row.insert("value".to_owned(), "UNPROTECTED_ROW_PUBLIC_444".to_owned());
    public_row.insert("protected".to_owned(), String::new());
    upsert_document_row(&pass_doc, "p-public", &public_row, attr).unwrap();

    let pass_state = project_loro_document(&pass_doc);
    let pass_rows = to_projector_rows(&list_document_rows(&pass_doc));
    let pass_search = extract_document_search_projection(&pass_state, &[], &pass_rows).unwrap();
    assert!(pass_search.structured_text.contains("Recovery Seed"));
    assert!(
        pass_search
            .structured_text
            .contains("UNPROTECTED_ROW_PUBLIC_444")
    );
    assert!(
        !pass_search
            .structured_text
            .contains("PASS_PRIMARY_SECRET_111")
    );
    assert!(!pass_search.structured_text.contains("PASS_TOTP_SECRET_222"));
    assert!(
        !pass_search
            .structured_text
            .contains("PROTECTED_ROW_SECRET_333")
    );

    materialize_document_projections(
        conn,
        &pass_doc,
        &DocumentMaterializationInput {
            local_id: "doc-pass",
            document_id: None,
            container_id: Some("ctr-sec"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-01-01T00:00:00Z",
        },
    )
    .unwrap();
    assert_eq!(
        search_documents_hybrid(conn, "UNPROTECTED_ROW_PUBLIC_444", 10).unwrap(),
        vec!["doc-pass"]
    );
    for secret in [
        "PASS_PRIMARY_SECRET_111",
        "PASS_TOTP_SECRET_222",
        "PROTECTED_ROW_SECRET_333",
    ] {
        assert_eq!(
            search_documents_hybrid(conn, secret, 10).unwrap().len(),
            0,
            "secret {secret} leaked into FTS5"
        );
    }
}

#[test]
fn env_file_and_passcode_protected_row_secrets_are_redacted_in_search_and_fts5() {
    let dir = TempTestDir::new("redact-secrets");
    let db_path = dir.path().join("redact.db");
    let key = [0x55_u8; 32];
    let mut conn =
        NativeSqliteConnection::open_persistent(db_path.to_str().unwrap(), &key).unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();

    let attr = DocumentRowAttribution {
        user_id: "u1".to_owned(),
        at: "2026-01-01T00:00:00Z".to_owned(),
    };
    assert_env_file_redaction(&mut conn, &attr);
    assert_passcode_redaction(&mut conn, &attr);
}

fn assert_debug_redacts(out: &str, forbidden: &[&str], expected_marker: &str) {
    for secret in forbidden {
        assert!(
            !out.contains(secret),
            "secret `{secret}` leaked into Debug output: {out}"
        );
    }
    assert!(out.contains(expected_marker));
}

#[test]
fn sync_secret_and_credential_types_redact_debug_output() {
    use zeroize::Zeroizing;

    use crate::sync::auth::{AuthenticateOptions, AuthenticatedSession, TwoFactorCredential};
    use crate::sync::crypto::{KemKeyPair, OpenedUserKeyringEntry};
    use crate::sync::crypto_dek::OpenedDocumentDekEntry;
    use crate::sync::crypto_kek::OpenedContainerKekEntry;
    use crate::sync::device_chain::{EpochSecretMap, RecoveredUserKeyEpochs};
    use crate::sync::http::{LoginWsTicket, SessionContext};

    let kem = KemKeyPair {
        public_key: vec![1, 2, 3],
        secret_key: Zeroizing::new(vec![0xab, 0xcd, 0xef]),
    };
    let user_kr = OpenedUserKeyringEntry {
        key_epoch: 1,
        user_encryption_key_fingerprint: "a".repeat(64),
        secret: Zeroizing::new([0xde_u8; 32]),
    };
    let kek = OpenedContainerKekEntry {
        key_epoch: 1,
        container_key_epoch_id: "id-1".to_owned(),
        key_material: Zeroizing::new([0xad_u8; 32]),
    };
    let dek = OpenedDocumentDekEntry {
        content_key_epoch: 1,
        content_key_commitment: "b".repeat(64),
        key_material: Zeroizing::new([0xbe_u8; 32]),
    };
    let mut epochs = EpochSecretMap::new();
    epochs.insert(1, Zeroizing::new([0xef_u8; 32]));
    let recovered = RecoveredUserKeyEpochs {
        head_key_epoch: 1,
        secrets_by_epoch: epochs,
    };
    let ws_ticket = LoginWsTicket {
        ticket: "SECRET_WS_TICKET_XYZ".to_owned(),
        issued_at_ms: 123,
    };
    let session = SessionContext {
        user_id: "user-1".to_owned(),
        token: "SECRET_BEARER_TOKEN_999".to_owned(),
        issued_at_ms: 123,
        login_ws_ticket: Some(ws_ticket.clone()),
    };
    let totp = TwoFactorCredential::TotpCode("SECRET_TOTP_654321");
    let rec = TwoFactorCredential::RecoveryCode("SECRET_RECOVERY_ABCD");
    let opts = AuthenticateOptions {
        user_id: Some("user-1"),
        two_factor: Some(totp.clone()),
        two_factor_device_token: Some("SECRET_DEV_TOK_777"),
        ..AuthenticateOptions::default()
    };
    let authed = AuthenticatedSession {
        session: session.clone(),
        organization_id: Some("org-1".to_owned()),
        root_container_id: None,
        is_root: false,
        two_factor_device_token: Some("SECRET_NEW_DEV_TOK_888".to_owned()),
        user_device_head_version: None,
        user_device_head_state_hash: None,
    };

    let all_debug = format!(
        "{kem:?}\n{kem:#?}\n{user_kr:?}\n{kek:?}\n{dek:?}\n{recovered:?}\n{ws_ticket:?}\n{session:?}\n{totp:?}\n{rec:?}\n{opts:?}\n{authed:?}"
    );
    assert_debug_redacts(
        &all_debug,
        &[
            "171, 205, 239", // [0xab, 0xcd, 0xef]
            "222, 222",      // [0xde; 32]
            "173, 173",      // [0xad; 32]
            "190, 190",      // [0xbe; 32]
            "239, 239",      // [0xef; 32]
            "SECRET_WS_TICKET_XYZ",
            "SECRET_BEARER_TOKEN_999",
            "SECRET_TOTP_654321",
            "SECRET_RECOVERY_ABCD",
            "SECRET_DEV_TOK_777",
            "SECRET_NEW_DEV_TOK_888",
        ],
        "[REDACTED]",
    );
}

#[test]
fn sync_recovery_and_push_types_redact_debug_output() {
    use zeroize::Zeroizing;

    use crate::sync::device_chain::EpochSecretMap;

    let mut kek_epochs = EpochSecretMap::new();
    kek_epochs.insert(1, Zeroizing::new([0x5a_u8; 32]));
    let container_keks = crate::sync::projections_logs::RecoveredContainerKeks {
        by_epoch: kek_epochs,
    };
    let mut dek_epochs = EpochSecretMap::new();
    dek_epochs.insert(1, Zeroizing::new([0x6b_u8; 32]));
    let doc_deks = crate::sync::projections_logs::RecoveredDocumentDeks {
        by_epoch: dek_epochs,
    };
    let frontier = crate::sync::document_sync_wire::DocumentPullFrontier {
        document_id: "doc-1".to_owned(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: "a".repeat(64),
        expected_target_hash: "b".repeat(64),
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let auth_refs = serde_json::json!([]);
    let push_req = crate::sync::document_push::DocumentPushRequest {
        app_kind: "notes",
        local_id: "loc-1",
        organization_id: "org-1",
        frontier: &frontier,
        current_dek: Zeroizing::new([0x7c_u8; 32]),
        authorizing_container_path_refs: &auth_refs,
        dependency_manifest_hashes: &[],
        writer_user_id: "u-1",
        writer_device_id: "d-1",
        writer_public_key: &[0x11_u8; 4],
        writer_secret_key: Zeroizing::new(vec![0x8d_u8; 32]),
        content_key_bundle: None,
        peer_signer_keys: None,
        rekey_only_pass_count: 0,
        now_iso: "2026-04-01T00:00:00Z",
    };

    let debug_out = format!("{container_keks:?}\n{doc_deks:?}\n{push_req:?}\n{push_req:#?}");
    assert_debug_redacts(
        &debug_out,
        &["90, 90", "107, 107", "124, 124", "141, 141"],
        "[REDACTED]",
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn sync_attachment_and_coordinator_types_redact_debug_output() {
    use zeroize::Zeroizing;

    use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
    use crate::sync::attachments::{
        AttachmentAccessMaterial, AttachmentEventSigner, AttachmentUploadInput,
        BlobDownloadDescriptorWire, BlobDownloadSourceWire, HydrateAttachmentsInput,
        MultipartPartUploadGrantWire, prepare_blob_encryption,
    };
    use crate::sync::coordinator::{SyncEngine, SyncEngineConfig};
    use crate::sync::document_sync_wire::{
        DirectContainerAuthFixture, DocumentWriteAuthorizationEvidence, WriterKeyMap,
    };
    use crate::sync::http::SessionContext;
    use tearleads_client::repos::attachments::PendingAttachmentRecord;

    let plan = prepare_blob_encryption(
        &PureRustBulkCrypto,
        "org-red",
        "11111111-1111-4111-8111-111111111111",
        1,
        &[0x4b_u8; 32],
        &[0x19_u8; 12],
        &SliceBlobSource(b"secret attachment plaintext"),
    )
    .unwrap();
    let signer = AttachmentEventSigner {
        signer_user_id: "u-red",
        signer_device_id: "d-red",
        signer_public_key: &[0x11_u8; 32],
        signer_secret_key: &[0x9e_u8; 32],
    };
    let upload_in = AttachmentUploadInput {
        pending: PendingAttachmentRecord {
            local_id: "loc-1".to_owned(),
            slot_id: "slot-1".to_owned(),
            name: "secret.txt".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            storage_key: "k-1".to_owned(),
            byte_length: 10,
            content_sha256: "a".repeat(64),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            requeued: false,
            upload: None,
        },
        document_id: "doc-1",
        expected_binding_id: None,
        initial_access: AttachmentAccessMaterial {
            organization_id: "org-red".to_owned(),
            document_manifest_hash: "b".repeat(64),
            authorizing_container_path_refs: serde_json::json!([]),
            authorizing_container_manifest_hashes: Vec::new(),
            wrap_targets: Vec::new(),
            container_public_keys_by_epoch_id: StringMap::new(),
        },
        signer,
        carried_document_sync: None,
        now_iso: "2026-04-01T00:00:00Z",
    };
    let (mh, th, cmh) = ("b".repeat(64), "c".repeat(64), "d".repeat(64));
    let auth_spec = DirectContainerAuthFixture::new("doc-1", "org-red", &mh, &th, "ctr-1", &cmh);
    let doc_auth = DocumentWriteAuthorizationEvidence::single_direct_container(&auth_spec, &[]);
    let mut keks = StringMap::new();
    keks.insert("cke-1".to_owned(), Zeroizing::new([0x7f_u8; 32]));
    let (mut rejected, pks, held) = (StringSet::new(), WriterKeyMap::new(), StringMap::new());
    let hydrate_in = HydrateAttachmentsInput {
        local_id: "loc-1",
        document_id: "doc-1",
        organization_id: "org-red",
        slots: &[],
        held_slots: &held,
        document_authorization: &doc_auth,
        signer_public_keys: &pks,
        container_keks_by_epoch_id: &keks,
        rejected_served_bindings: &mut rejected,
        now_iso: "2026-04-01T00:00:00Z",
    };
    let mut engine = SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "notes".to_owned(),
        user_id: "u-red".to_owned(),
        device_id: "d-red".to_owned(),
    });
    engine
        .set_session(SessionContext {
            user_id: "u-red".to_owned(),
            token: "SECRET_COORDINATOR_TOKEN_4242".to_owned(),
            issued_at_ms: 1,
            login_ws_ticket: None,
        })
        .unwrap();

    let grant = MultipartPartUploadGrantWire {
        part_number: 1,
        byte_length: 1024,
        content_md5: "md5==".to_owned(),
        signed_url: "https://r2.example/put?X-Amz-Signature=SECRET_UPLOAD_SIG_111".to_owned(),
        expires_at: "2026-04-01T01:00:00Z".to_owned(),
    };
    let dl_desc = BlobDownloadDescriptorWire {
        blob_id: "b-1".to_owned(),
        byte_length: 1024,
        sha256: "a".repeat(64),
        source: BlobDownloadSourceWire::SignedUrl {
            url: "https://r2.example/get?X-Amz-Signature=SECRET_DOWNLOAD_SIG_222".to_owned(),
            expires_at: "2026-04-01T01:00:00Z".to_owned(),
        },
    };
    let out = format!(
        "{plan:?}\n{:?}\n{upload_in:?}\n{hydrate_in:?}\n{engine:?}\n{grant:?}\n{grant:#?}\n{dl_desc:?}\n{dl_desc:#?}",
        upload_in.signer
    );
    assert_debug_redacts(
        &out,
        &[
            "75, 75",
            "158, 158",
            "127, 127",
            "SECRET_COORDINATOR_TOKEN_4242",
            "SECRET_UPLOAD_SIG_111",
            "SECRET_DOWNLOAD_SIG_222",
        ],
        "[REDACTED]",
    );
}

#[test]
fn auth_device_input_types_redact_debug_output() {
    use crate::auth::{
        device_enrollment::{EnrollUserDeviceInput, RootKeyMaterial},
        device_management::{
            DeviceFieldUpdate, DeviceMutationActor, ListUserDevicesInput, RemoveUserDeviceInput,
            RotateUserDeviceKeyEpochInput, UpdateUserDeviceFieldInput,
        },
        device_pairing::{ApproveDevicePairingInput, DevicePairingCandidate},
    };
    use zeroize::Zeroizing;

    let root = RootKeyMaterial {
        signing_public_key: vec![0x11_u8; 4],
        signing_secret_key: Zeroizing::new(vec![0x7a_u8; 16]),
        recovery_public_key: vec![0x22_u8; 4],
        recovery_secret_key: Zeroizing::new(vec![0x8b_u8; 16]),
    };
    let actor = DeviceMutationActor::Device {
        device_id: "dev-actor",
        signing_secret_key: &[0x9c_u8; 16],
        encapsulation_secret_key: &[0xad_u8; 16],
        root_key: Some(&root),
    };
    let (u, d, spk, rpk, now) = (
        "u-auth",
        "dev-2",
        root.signing_public_key.as_slice(),
        root.recovery_public_key.as_slice(),
        "2026-04-01T00:00:00Z",
    );
    let list_in = ListUserDevicesInput {
        user_id: u,
        current_device_id: Some("dev-1"),
        root_signing_public_key: spk,
        root_recovery_public_key: rpk,
        unwrap_secret_key: &[0xbe_u8; 16],
        now_iso: now,
    };
    let enroll_in = EnrollUserDeviceInput {
        user_id: u,
        label: Some("Laptop"),
        descriptor: None,
        root_keys: &root,
        now_iso: now,
    };
    let remove_in = RemoveUserDeviceInput {
        user_id: u,
        target_device_id: d,
        root_signing_public_key: spk,
        root_recovery_public_key: rpk,
        actor,
        now_iso: now,
    };
    let update = DeviceFieldUpdate::Label(Some("Renamed".to_owned()));
    let update_in = UpdateUserDeviceFieldInput {
        user_id: u,
        target_device_id: d,
        update: &update,
        root_signing_public_key: spk,
        root_recovery_public_key: rpk,
        actor,
        now_iso: now,
    };
    let rotate_in = RotateUserDeviceKeyEpochInput {
        user_id: u,
        root_signing_public_key: spk,
        root_recovery_public_key: rpk,
        actor,
        now_iso: now,
    };
    let candidate = DevicePairingCandidate {
        pairing_id: "pair-1".to_owned(),
        pairing_nonce_hex: Zeroizing::new("SECRET_PAIRING_NONCE_999".to_owned()),
        commitment_hex: "a".repeat(64),
        sas_code: "123-456".to_owned(),
        device_id: "dev-new".to_owned(),
        signing_public_key: vec![0x33_u8; 4],
        encapsulation_public_key: vec![0x44_u8; 4],
        descriptor: None,
        expires_at: "2026-04-01T01:00:00Z".to_owned(),
    };
    let approve_in = ApproveDevicePairingInput {
        user_id: u,
        candidate: &candidate,
        label: Some("Phone"),
        root_signing_public_key: spk,
        root_recovery_public_key: rpk,
        actor,
        now_iso: now,
    };
    let out = [
        format!("{list_in:?}\n{list_in:#?}\n{enroll_in:?}\n{enroll_in:#?}"),
        format!("{remove_in:?}\n{update_in:?}\n{rotate_in:?}\n{approve_in:?}\n{approve_in:#?}"),
    ]
    .join("\n");
    let secrets = ["122, 122", "139, 139", "156, 156", "173, 173", "190, 190"];
    assert_debug_redacts(&out, &secrets, "ListUserDevicesInput {\n");
    assert_debug_redacts(
        &out,
        &["SECRET_PAIRING_NONCE_999"],
        "ApproveDevicePairingInput {\n",
    );
}

#[test]
fn built_principal_policy_redacts_debug_output() {
    use crate::auth::register_policies::BuiltPrincipalPolicy;
    use zeroize::Zeroizing;

    let policy = BuiltPrincipalPolicy {
        principal_type: "group".to_owned(),
        principal_id: "grp-1".to_owned(),
        state_hash: "a".repeat(64),
        key_fingerprint: "b".repeat(64),
        encapsulation_public_key_b64: "AAAA".to_owned(),
        secret_key: Zeroizing::new(vec![0xcf_u8; 16]),
        state_json: serde_json::json!({}),
        payload_json: serde_json::json!({}),
        projection_json: serde_json::json!([]),
        grants_json: serde_json::json!([]),
        member_envelopes_json: serde_json::json!([]),
        request_json: serde_json::json!({}),
    };
    let out = format!("{policy:?}\n{policy:#?}");
    assert_debug_redacts(&out, &["207, 207"], "BuiltPrincipalPolicy {\n");
}

#[test]
fn http_requests_and_responses_hide_credentials_bodies_and_signed_queries() {
    use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest, HttpResponse};

    use crate::auth::device_pairing::PAIRING_STATUS_TOKEN_HEADER;

    let header = |name: &str, value: &str| HttpHeader {
        name: name.to_owned(),
        value: value.to_owned(),
    };
    let request = HttpRequest {
        method: HttpMethod::Post,
        url: "https://r2.example/put?X-Amz-Signature=SECRET_SIGNATURE_1".to_owned(),
        headers: vec![
            header("Accept", "application/json"),
            header("authorization", "Bearer SECRET_BEARER_2"),
            header("Authorization", "Bearer SECRET_BEARER_2"),
            header(PAIRING_STATUS_TOKEN_HEADER, "SECRET_STATUS_TOKEN_3"),
            header("X-Added-Later", "SECRET_UNKNOWN_4"),
        ],
        body: vec![0x6e_u8; 3],
    };
    let response = HttpResponse {
        status: 200,
        headers: vec![header("ETag", "etag-1")],
        body: vec![0x6e_u8; 4],
    };
    let out = format!("{request:?}\n{request:#?}\n{response:?}");
    let secrets = [
        "SECRET_SIGNATURE_1",
        "SECRET_BEARER_2",
        "SECRET_STATUS_TOKEN_3",
        "SECRET_UNKNOWN_4",
        "110, 110",
    ];
    assert_debug_redacts(&out, &secrets, "[REDACTED]");
    for shown in [
        "Post",
        "X-Added-Later",
        "https://r2.example/put",
        "application/json",
        "etag-1",
        "body_length: 3",
        "body_length: 4",
    ] {
        assert!(out.contains(shown), "`{shown}` is missing: {out}");
    }
}

#[test]
fn stored_and_authored_device_keys_redact_debug_output() {
    use tearleads_client::repos::attachments::StagedAttachmentUpload;
    use tearleads_client::repos::device_enrollments::{
        DeviceEnrollmentStatus, UserDeviceEnrollment,
    };
    use tearleads_core::envelope::dek::DekRecipient;

    use crate::auth::device_keys::{AuthorDeviceStateInput, DeviceStateSigner};

    let enrollment = UserDeviceEnrollment {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        user_id: "user-1".to_owned(),
        status: DeviceEnrollmentStatus::Enrolled,
        device_id: "device-1".to_owned(),
        signing_public_key: "PUBLIC_1".to_owned(),
        signing_private_key: "SECRET_SIGNING_1".to_owned(),
        encapsulation_public_key: "PUBLIC_2".to_owned(),
        encapsulation_secret_key: "SECRET_ENCAPSULATION_2".to_owned(),
        key_epoch_secrets: "[\"SECRET_EPOCH_3\"]".to_owned(),
        chain_version: 1,
        chain_state_hash: "a".repeat(64),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    };
    let authored = AuthorDeviceStateInput {
        user_id: "user-1",
        root_signing_public_key: &[1],
        root_recovery_public_key: &[2],
        previous: None,
        add_devices: &[],
        remove_device_ids: &["device-2"],
        update_device_labels: &StringMap::new(),
        update_device_descriptors: &StringMap::new(),
        key_epoch_secrets: &[[0x6e_u8; 32]],
        signer: DeviceStateSigner::Root {
            signing_secret_key: &[0x6e_u8; 4],
        },
        signed_at: "2026-04-01T00:00:00Z",
    };
    let recipient = DekRecipient {
        public_key: &[3],
        encapsulation_seed: &[0x6e_u8; 32],
    };
    let staged = StagedAttachmentUpload {
        blob_id: "blob-1".to_owned(),
        content_key: "SECRET_CONTENT_KEY_4".to_owned(),
        iv: "iv-1".to_owned(),
        content_key_epoch: 1,
        plaintext_sha256: "b".repeat(64),
        multipart: None,
    };
    // Structs with a `Zeroizing` secret derive `Debug`, and rely on it showing nothing.
    let zeroizing = zeroize::Zeroizing::new([0x6e_u8; 32]);
    let out = format!(
        "{enrollment:?}\n{enrollment:#?}\n{authored:?}\n{recipient:?}\n{staged:?}\n{zeroizing:?}"
    );
    let secrets = [
        "SECRET_SIGNING_1",
        "SECRET_ENCAPSULATION_2",
        "SECRET_EPOCH_3",
        "SECRET_CONTENT_KEY_4",
        "110, 110",
    ];
    assert_debug_redacts(&out, &secrets, "[REDACTED]");
    for shown in ["device-1", "device-2", "blob-1"] {
        assert!(out.contains(shown), "`{shown}` is missing: {out}");
    }
}

#[test]
fn backup_and_transparency_inputs_redact_debug_output() {
    use crate::backup::{
        BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions,
    };
    use crate::transparency::WireVerifyMeta;

    let now = "2026-04-01T00:00:00Z";
    let export = ExportLocalBackupOptions {
        password: Some("SECRET_PASSWORD_1"),
        kdf_iterations: None,
        include_blobs: true,
        created_at: now,
        source: BackupSourceMetadata {
            database_id: Some("database-1".to_owned()),
            signing_fingerprint: None,
            user_agent: None,
        },
    };
    let restore = RestoreLocalBackupOptions {
        password: Some("SECRET_PASSWORD_2"),
        trust_domain: None,
        now_iso: now,
    };
    let meta = WireVerifyMeta {
        api_origin: "https://api.tearleads.test".to_owned(),
        bearer_token: Some("SECRET_BEARER_3".to_owned()),
        now_unix_seconds: 1,
        now_iso: now.to_owned(),
    };
    let out = format!("{export:?}\n{restore:?}\n{meta:?}");
    let secrets = ["SECRET_PASSWORD_1", "SECRET_PASSWORD_2", "SECRET_BEARER_3"];
    assert_debug_redacts(&out, &secrets, "[REDACTED]");
    assert!(out.contains("database-1"), "{out}");
}

#[cfg(feature = "billing")]
#[test]
fn checkout_intent_redacts_debug_output() {
    use crate::admin::org_billing_types::StripeCheckoutIntent;

    let checkout = StripeCheckoutIntent {
        subscription_id: "sub-1".to_owned(),
        client_secret: "SECRET_CLIENT_1".to_owned(),
    };
    let out = format!("{checkout:?}");
    assert_debug_redacts(&out, &["SECRET_CLIENT_1"], "[REDACTED]");
    assert!(out.contains("sub-1"), "{out}");
}
