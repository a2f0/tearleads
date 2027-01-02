//! What the tests of a dishonest server share: the stranger whose account the server
//! made, a note that no server has seen, and opening what was sent with a key that
//! the server holds.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure, upsert_document,
    upsert_document_projection,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{
    initialize_document_kind, read_document_text, set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, export_updates_since, import_update_slice,
};
use crate::sync::SyncError;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::crypto_records::{DocumentUpdateRecordMeta, decrypt_document_loro_update};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::hex_lower;
use crate::sync::mutations::{ContainerCreatePlan, ContainerMutationAuthor};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{answer, target_of};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_with_writer,
};
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, UserActor, make_root_plan, signer_keys_for,
};
use crate::sync::tests::sync_device_chain_tests::{DeviceChainFixture, device_chain_fixture_for};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;
use zeroize::Zeroizing;

pub(in crate::sync) const NOW: &str = "2026-04-01T00:00:00.000Z";
pub(in crate::sync) const STRANGER: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

fn stranger_device_chain() -> DeviceChainFixture {
    device_chain_fixture_for(STRANGER, 0x33)
}

/// A session that knows no key but the actor's own.
pub(in crate::sync) fn lane_alone(actor: &UserActor) -> DefaultSyncLaneExecutor {
    let mut exec = lane_of(actor);
    for (identity, key) in signer_keys_for(&[actor]) {
        exec.register_trusted_signer_key(identity, key).unwrap();
    }
    exec
}

/// What the server says of the stranger when the engine asks.
pub(in crate::sync) fn identity_of(stranger: &UserActor) -> Value {
    let chain = stranger_device_chain();
    let (author, rec_pk) = (&stranger.author, &chain.root_rec_pk);
    let pop = crate::test_support::test_signed_root_identity_pop(
        "https://api.tearleads.test",
        STRANGER,
        &author.signer_public_key,
        &author.signer_secret_key,
        rec_pk,
    );
    json!({
        "userId": STRANGER,
        "signingPublicKey": encode_canonical_base64(&author.signer_public_key),
        "signingKeyFingerprint": hex_lower(&sha256_bytes(&author.signer_public_key)),
        "encapsulationPublicKey": encode_canonical_base64(rec_pk),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(rec_pk)),
        "rootIdentityPop": pop,
    })
}

/// Answers for the stranger and for `folder`, if the request is for one of them.
pub(in crate::sync) fn answer_for_stranger(
    identity: &Value,
    folder: &Value,
    req: &HttpRequest,
) -> Option<HttpResponse> {
    if req
        .url
        .ends_with(&format!("/auth/user-identity/{STRANGER}"))
    {
        return Some(json_resp(200, identity));
    }
    if req.url.contains(&format!("/auth/device-states/{STRANGER}")) {
        return answer(&stranger_device_chain(), false, req);
    }
    req.url
        .ends_with("/containers/writer-projections/query")
        .then(|| encode_container_query_response(&[folder]))
}

/// The row of a note in `place`, which is its organization and its folder.
pub(in crate::sync) fn note_row(
    local_id: &str,
    document_id: Option<&str>,
    place: (&str, &str),
) -> DocumentProjectionRecord {
    let (organization_id, folder_id) = place;
    DocumentProjectionRecord {
        local_id: local_id.to_owned(),
        document_id: document_id.map(str::to_owned),
        container_id: Some(folder_id.to_owned()),
        organization_id: Some(organization_id.to_owned()),
        document_kind: "note".to_owned(),
        icon: None,
        title: "Note".to_owned(),
        updated_at: NOW.to_owned(),
    }
}

/// Alice, the stranger, and the root folder `folder_id` that the stranger signed for
/// `organization_id`: as made, and as served after it let Alice write to it.
pub(in crate::sync) fn root_of_stranger(
    home: &str,
    organization_id: &str,
    folder_id: &str,
) -> (UserActor, UserActor, ContainerCreatePlan, Value) {
    let mut rng = TestRng(41);
    let alice = UserActor::new(&mut rng, home, "alice", "dev-a");
    let chain = stranger_device_chain();
    let stranger_enc = derive_user_encryption_key_pair(&chain.ep1_secret).unwrap();
    let stranger = UserActor {
        author: ContainerMutationAuthor {
            organization_id: organization_id.to_owned(),
            signer_user_id: STRANGER.to_owned(),
            signer_device_id: "root".to_owned(),
            signer_public_key: chain.root_sign_pk.clone(),
            signer_secret_key: Zeroizing::new(chain.root_sign_priv.clone()),
        },
        target: target_of(&chain),
        kem_sk: stranger_enc.secret_key,
    };
    let made = make_root_plan(&mut rng, organization_id, folder_id, &stranger);
    let (served, _) = share_container_with_writer(
        &mut SplitMixRng(0xF0E),
        &made.writer_projection,
        &stranger,
        &alice,
        NOW,
    );
    (alice, stranger, made, served)
}

/// Writes the note `local_id`, called `note-` and a digit, with one edit that no
/// server has seen. `place` is its organization and its folder.
pub(in crate::sync) fn write_note(
    db: &mut NativeSqliteConnection,
    local_id: &str,
    document_id: Option<&str>,
    place: (&str, &str),
    text: &str,
) {
    let note = create_document_with_peer_id(101).unwrap();
    initialize_document_kind(&note, "note").unwrap();
    set_document_text(&note, text).unwrap();
    let record = document_record("documents", local_id, document_id);
    let _ = upsert_document(db, &record).unwrap();
    let row = note_row(local_id, document_id, place);
    upsert_document_projection(db, &row, "", None).unwrap();
    let digit = local_id.strip_prefix("note-").unwrap();
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: format!("local:{local_id}"),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&export_updates_since(&note, None).unwrap()),
            created_at: NOW.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: format!("11111111-1111-4111-8111-11111111111{digit}"),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

/// The text of `update`, opened with nothing but the key of `folder`.
pub(in crate::sync) fn opened_with(
    folder: &ContainerCreatePlan,
    organization_id: &str,
    document_id: &str,
    content_key: &Value,
    update: &Value,
) -> Result<Option<String>, SyncError> {
    let folder_keys = StringMap::from([(
        folder.container_key_epoch_id.clone(),
        folder.container_kek.clone(),
    )]);
    let Some(key) = unwrap_document_dek_from_targets(
        document_id,
        1,
        content_key["contentKeyCommitment"].as_str().unwrap(),
        content_key["targets"].as_array(),
        &folder_keys,
    )?
    else {
        return Ok(None);
    };
    Ok(Some(opened_text(
        &key,
        organization_id,
        document_id,
        1,
        update,
    )))
}

/// The text of `update`, opened with the `key` that its document has at `key_epoch`.
pub(in crate::sync) fn opened_text(
    key: &[u8; 32],
    organization_id: &str,
    document_id: &str,
    key_epoch: u32,
    update: &Value,
) -> String {
    let field = |name: &str| update[name].as_str().unwrap();
    let opened = decrypt_document_loro_update(
        &PureRustBulkCrypto,
        key,
        &DocumentUpdateRecordMeta {
            organization_id,
            document_id,
            content_key_epoch: key_epoch,
            update_id: field("id"),
            partial_start_vv: field("partialStartVersionVector"),
            partial_end_vv: field("partialEndVersionVector"),
            dependency_vv: field("dependencyVersionVector"),
        },
        field("plaintextHash"),
        field("encryptedData"),
    )
    .unwrap();
    let read = create_document_with_peer_id(9).unwrap();
    import_update_slice(&read, &opened).unwrap();
    read_document_text(&read)
}

pub(in crate::sync) fn document_record(
    app_kind: &str,
    local_id: &str,
    document_id: Option<&str>,
) -> DocumentRecord {
    DocumentRecord {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        document_id: document_id.map(str::to_owned),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: "write".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: NOW.to_owned(),
    }
}
