//! Scenarios 4 & 6 for the live-API parity suite:
//! - Encrypted Attachment v2 multi-chunk (> 64 KiB) round-trip via loopback S3
//! - Principal policy sync (updated + conditional unchanged) & org read-model v6

#![allow(clippy::unwrap_used, clippy::expect_used, unreachable_pub)]

use loro::{LoroMap, LoroValue};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections, upsert_pending_attachment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::{
    OrgReadModelReconcileOutcome, reconcile_organization_read_model,
};
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::create_document_with_peer_id;
use tearleads_engine::crdt::document_shape::{
    DOCUMENT_CONTENT_MAP_KEY, initialize_document_kind, set_document_text,
};
use tearleads_engine::sync::coordinator::SyncEngineDeps;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::principal_sync::{
    PrincipalPolicySignerKey, PrincipalPolicySyncOutcome, PrincipalPolicySyncRequest,
};

use super::harness::{APP_KIND, LiveClient, NOW_ISO, ProvisionData};
use super::scenarios_doc::create_shared_folder;

pub fn run_encrypted_attachment_v2_round_trip(provision: &ProvisionData) {
    let mut alice = LiveClient::boot(
        "s4-alice",
        provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        3001,
    );
    let mut bob = LiveClient::boot(
        "s4-bob",
        provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        4001,
    );
    alice.connect_realtime_and_crawl();
    bob.connect_realtime_and_crawl();

    let folder_id = create_shared_folder(
        &mut alice,
        &provision.bob.user_id,
        &provision.alice.root_container_id,
    );

    // 80 KiB deterministic binary payload crossing the 64 KiB blob v2 AEAD chunk boundary.
    let payload: Vec<u8> = (0..81_920_usize)
        .map(|i| u8::try_from((i * 31 + 17) % 251).unwrap())
        .collect();
    let expected_sha256 = hex_lower(&sha256_bytes(&payload));
    let slot_id = "slot-photo-v2";
    let local_storage_key = format!("pending-{}", random_uuid_v4(&mut alice.rng).unwrap());
    alice
        .store
        .blobs_mut()
        .write_blob(&local_storage_key, &payload)
        .expect("write local encrypted pending blob");

    let doc = create_document_with_peer_id(alice.executor.peer_id()).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "Attachment Round-Trip Note").unwrap();
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let slot_map = content
        .insert_container(&format!("attachment:{slot_id}"), LoroMap::new())
        .unwrap();
    slot_map
        .insert(
            "contentSha256",
            LoroValue::String(expected_sha256.clone().into()),
        )
        .unwrap();
    slot_map
        .insert("name", LoroValue::String("sample-80k.bin".into()))
        .unwrap();
    slot_map
        .insert(
            "byteLength",
            LoroValue::I64(i64::try_from(payload.len()).unwrap()),
        )
        .unwrap();
    slot_map
        .insert(
            "mimeType",
            LoroValue::String("application/octet-stream".into()),
        )
        .unwrap();
    doc.commit();

    let local_id_alice = format!("local-att-{}", random_uuid_v4(&mut alice.rng).unwrap());
    let created = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        alice
            .executor
            .create_document(
                alice.store.db_mut(),
                &mut client,
                &mut alice.rng,
                alice.engine.held_citations_mut(),
                tearleads_engine::sync::CreateDocumentInContainerInput {
                    app_kind: APP_KIND,
                    local_id: &local_id_alice,
                    container_id: &folder_id,
                    initial_doc: Some(&doc),
                    now_iso: &NOW_ISO,
                },
            )
            .expect("create document with attachment slot")
    };
    let doc_id = created.ack.id.clone();

    upsert_pending_attachment(
        alice.store.db_mut(),
        &PendingAttachmentRecord {
            local_id: local_id_alice.clone(),
            slot_id: slot_id.to_owned(),
            name: "sample-80k.bin".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            storage_key: local_storage_key,
            byte_length: i64::try_from(payload.len()).unwrap(),
            content_sha256: expected_sha256.clone(),
            created_at: NOW_ISO.clone(),
            requeued: false,
            upload: None,
        },
    )
    .expect("upsert pending attachment");

    alice
        .engine
        .request_document_sync(local_id_alice.clone(), doc_id.clone());
    alice.drain_sync();
    alice
        .engine
        .request_attachment_sync(local_id_alice, doc_id.clone());
    alice.drain_sync();
    assert_eq!(alice.executor.stats().attachment_syncs_run, 1);

    bob.engine.request_container_crawl(None);
    bob.engine.request_document_lane_crawl(folder_id);
    bob.drain_sync();
    let local_id_bob = bob.find_local_id(&doc_id);
    bob.engine
        .request_attachment_sync(local_id_bob.clone(), doc_id);
    bob.drain_sync();
    assert_eq!(bob.executor.stats().attachment_syncs_run, 1);

    let projs = list_attachment_blob_projections(bob.store.db_mut(), &local_id_bob)
        .expect("list Bob attachment projections");
    assert_eq!(projs.len(), 1);
    assert_eq!(projs[0].slot_id, slot_id);
    assert_eq!(projs[0].content_sha256, expected_sha256);
    assert_eq!(projs[0].byte_length, i64::try_from(payload.len()).unwrap());

    let hydrated_bytes = bob
        .store
        .blobs_mut()
        .read_blob(&projs[0].storage_key)
        .expect("read hydrated encrypted blob")
        .expect("hydrated blob bytes present");
    assert_eq!(hydrated_bytes, payload);
    assert_eq!(hex_lower(&sha256_bytes(&hydrated_bytes)), expected_sha256);
}

pub fn run_principal_policy_and_org_read_model_scenario(provision: &ProvisionData) {
    let mut alice = LiveClient::boot(
        "s6-alice",
        provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        7001,
    );
    let mut bob = LiveClient::boot(
        "s6-bob",
        provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        8001,
    );

    let alice_root_fp = hex_lower(&sha256_bytes(&provision.alice.root_signing_pk));
    let signers = vec![PrincipalPolicySignerKey {
        user_id: provision.alice.user_id.clone(),
        signing_key_fingerprint: alice_root_fp,
        signing_public_key: provision.alice.root_signing_pk.clone(),
    }];
    let req = PrincipalPolicySyncRequest {
        organization_id: &provision.alice.organization_id,
        principal_type: "organization",
        principal_id: &provision.alice.organization_id,
        signers: &signers,
        expected_reference: None,
        now_iso: &NOW_ISO,
    };

    let first = {
        let (db, blobs) = alice.store.split_mut();
        let mut deps = SyncEngineDeps {
            storage: db,
            http: &mut alice.http,
            ws: &mut alice.ws,
            blob_store: blobs,
            crypto: &alice.crypto,
            clock: &alice.clock,
            rng: &mut alice.rng,
        };
        alice
            .engine
            .sync_principal(&mut deps, &req)
            .expect("sync live organization principal policy")
    };
    let head = match first {
        PrincipalPolicySyncOutcome::Updated { head, .. } => head,
        PrincipalPolicySyncOutcome::Unchanged { .. } => {
            panic!("first principal policy sync must be Updated")
        }
    };
    assert_eq!(head.principal_id, provision.alice.organization_id);
    assert!(head.version >= 1);

    let second = {
        let (db, blobs) = alice.store.split_mut();
        let mut deps = SyncEngineDeps {
            storage: db,
            http: &mut alice.http,
            ws: &mut alice.ws,
            blob_store: blobs,
            crypto: &alice.crypto,
            clock: &alice.clock,
            rng: &mut alice.rng,
        };
        alice
            .engine
            .sync_principal(&mut deps, &req)
            .expect("conditional second principal policy sync")
    };
    assert!(matches!(
        second,
        PrincipalPolicySyncOutcome::Unchanged { .. }
    ));

    for client_actor in [&mut alice, &mut bob] {
        let sync_http = client_actor
            .engine
            .http_client(&mut client_actor.http, &client_actor.clock)
            .unwrap();
        let mut admin_http = AdminHttpClient::from_sync_client(sync_http);
        let outcome = reconcile_organization_read_model(
            client_actor.store.db_mut(),
            &mut admin_http,
            &provision.alice.organization_id,
            &client_actor.user_id,
            &NOW_ISO,
        )
        .expect("reconcile live org read-model v6");
        let snapshot = match outcome {
            OrgReadModelReconcileOutcome::Reconciled { snapshot, .. } => snapshot,
            OrgReadModelReconcileOutcome::AccessDenied => {
                panic!("org member should not be AccessDenied on org read-model")
            }
        };
        assert_eq!(
            snapshot.state.organization_id,
            provision.alice.organization_id
        );
        assert!(
            snapshot.group_members.iter().any(|m| {
                m.user_id == provision.bob.user_id && m.group_id == provision.alice_member_group_id
            }),
            "expected Bob in Alice's organization Members group in v6 read model"
        );
    }
}
