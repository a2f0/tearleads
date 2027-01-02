//! Tests of what the steps of seeding share: the checkpoint and blob writes, the next policy of an
//! organization, and the folder and projection fields that a step starts from.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::history::DocumentHistoryCheckpoint;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::group_metadata::GroupMetadataKey;
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::auth::derive_system_container_id;
use crate::blobs::{BlobError, BlobStorePort, MemoryBlobStore};
use crate::crdt::document_shape::DocumentAttachment;
use crate::sync::attachments::seed_file_key;
use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, UserActor, status_resp};
use crate::test_support::{FixedClock, TestRng};

use super::SeedError;
use super::container_metadata_retry::build_frontier_from_doc_projection;
use super::deterministic::{derive_organization_trash_system_slot, seed_digest_bytes};
use super::document_builder::{
    LocalSeedDocumentParams, SeedDocumentBuildInput, create_seeded_document_local,
};
use super::documents::{PreparedAttachment, SeedDocument};
use super::roster_commit::commit_group_policy_with_org_successor;
use super::roster_grants::{NextOrganizationPolicy, extract_member_envelopes};
use super::runner::seed_continuity_local;
use super::runner_local_containers::ensure_trash_container_local;
use super::tests_online::{make_admin_client, make_roster_ctx, owner_roster_entries};
use super::tests_v9_helpers::{V9LocalHarness, v9_local_input};
use super::tests_v9_owner_merge::{build_owner_rows_source, owner_input};
use super::writes::{AddedBlobs, save_checkpoint};

const NOW: &str = "2026-04-01T00:00:00.000Z";

fn attachment(bytes: &[u8]) -> PreparedAttachment {
    PreparedAttachment {
        bytes: bytes.to_vec(),
        intent: DocumentAttachment {
            content_sha256: seed_digest_bytes(bytes),
            slot_id: format!("slot-{}", bytes.len()),
            name: "file.pdf".to_owned(),
            byte_length: bytes.len() as u64,
            mime_type: Some("application/pdf".to_owned()),
        },
    }
}

fn key_of(bytes: &[u8]) -> String {
    seed_file_key(&seed_digest_bytes(bytes))
}

fn exec(db: &mut NativeSqliteConnection, sql: &str) {
    let (sql, bindings) = (sql.to_owned(), Vec::new());
    let _ = db.exec(&SqlQuery { sql, bindings }).unwrap();
}

/// Makes the device refuse to save the document `local_id`.
fn refuse_document(db: &mut NativeSqliteConnection, local_id: &str) {
    exec(
        db,
        &format!(
            r#"CREATE TRIGGER "refuse_document" BEFORE INSERT ON "documents"
           WHEN NEW."local_id" = '{local_id}' BEGIN SELECT RAISE(ABORT, 'no room for it'); END"#
        ),
    );
}

#[test]
fn a_checkpoint_is_saved_only_in_place_of_the_expected_one() {
    let (mut h, _) = V9LocalHarness::root_only("seed-save-checkpoint", "save.db", 111, 71);
    let checkpoint = |revision: &str| DocumentHistoryCheckpoint {
        app_kind: "documents".to_owned(),
        local_id: "loc-1".to_owned(),
        snapshot: "snapshot".to_owned(),
        end_version_vector: "vv".to_owned(),
        revision: revision.to_owned(),
        updated_at: NOW.to_owned(),
    };
    save_checkpoint(&mut h.db, &checkpoint("rev-1"), None, "another copy of").unwrap();
    save_checkpoint(&mut h.db, &checkpoint("rev-2"), Some("rev-1"), "unused").unwrap();
    for expected in [None, Some("rev-1")] {
        let refused = save_checkpoint(&mut h.db, &checkpoint("rev-3"), expected, "changed");
        let Err(RepoError::Conflict(message)) = refused else {
            panic!("expected a conflict, got {refused:?}");
        };
        assert_eq!(message, "changed loc-1");
    }
}

/// A store that has no room for `too_big`.
struct FullStore {
    files: MemoryBlobStore,
    too_big: String,
}

impl BlobStorePort for FullStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.files.read_blob(storage_key)
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        if storage_key == self.too_big {
            return Err(BlobError::Io("the disk is full".to_owned()));
        }
        self.files.write_blob(storage_key, bytes)
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.files.delete_blob(storage_key)
    }
}

#[test]
fn a_failed_write_takes_back_only_the_blobs_that_were_added() {
    let (held, added, too_big) = (b"held".as_slice(), b"added".as_slice(), b"too big");
    let mut store = FullStore {
        files: MemoryBlobStore::new(),
        too_big: key_of(too_big),
    };
    store.write_blob(&key_of(held), held).unwrap();

    let mut blobs = AddedBlobs::default();
    for bytes in [held, added] {
        let key = blobs.write(&mut store, &attachment(bytes)).unwrap();
        assert_eq!(key, key_of(bytes));
        assert_eq!(store.read_blob(&key).unwrap().as_deref(), Some(bytes));
    }
    let refused = blobs.write(&mut store, &attachment(too_big));
    assert!(matches!(refused, Err(SeedError::Blob(BlobError::Io(_)))));
    assert_eq!(store.read_blob(&key_of(added)).unwrap(), None);
    assert_eq!(
        store.read_blob(&key_of(held)).unwrap().as_deref(),
        Some(held)
    );
}

#[test]
fn a_document_that_cannot_be_saved_leaves_no_blobs_behind() {
    let (mut h, key) = V9LocalHarness::root_only("seed-take-back-doc", "doc.db", 112, 72);
    refuse_document(&mut h.db, "loc-refused");
    let document = SeedDocument {
        id: None,
        key: "file/0".to_owned(),
        kind: "pdf".to_owned(),
        text: None,
        fields: None,
        rows: None,
        row_ids: Vec::new(),
        attachments: Vec::new(),
        favorite: false,
        relative_dates: None,
    };
    for (local_id, is_saved) in [("loc-refused", false), ("loc-saved", true)] {
        let bytes = local_id.as_bytes();
        let result = create_seeded_document_local(
            &mut h.db,
            &mut h.blobs,
            &LocalSeedDocumentParams {
                local_id,
                document_id: None,
                container_id: "root-1",
                organization_id: "org-1",
                timestamp_iso: NOW,
            },
            &SeedDocumentBuildInput {
                local_id,
                document: &document,
                attachments: &[attachment(bytes)],
                seed_tag: Some("tag-1"),
                signing_private_key: &key,
                writer_user_id: "user-maya",
                timestamp_iso: NOW,
                runtime_peer_seed: Some("device-1"),
                strict_validation: false,
            },
        );
        assert_eq!(result.is_ok(), is_saved, "{local_id}: {result:?}");
        let stored = h.blobs.read_blob(&key_of(bytes)).unwrap();
        assert_eq!(stored.is_some(), is_saved, "{local_id}");
    }
}

#[test]
fn an_owner_merge_that_cannot_be_saved_leaves_no_blobs_behind() {
    let (mut h, key) = V9LocalHarness::new("seed-take-back-owner", "owner.db", 113, 73);
    let self_local = "self_contact_v1_merged";
    let input = owner_input(&key, self_local);
    let source_with =
        |photos: &Value| build_owner_rows_source(&json!([]), photos, "maya@reyes.example");
    let _ = h.seed(&mut source_with(&json!([])), &input);

    // The contact is there by now, and gets a photo.
    let mut source = source_with(&json!([{ "file": "photo-1.jpg", "mimeType": "image/jpeg" }]));
    let photo = key_of(&[0xFF, 0xD8, 0xFF, 0xE0, 5, 6, 7, 8]);
    refuse_document(&mut h.db, self_local);
    let refused =
        seed_continuity_local(&mut h.db, &mut h.blobs, &h.clock, &mut source, &input).unwrap_err();
    assert!(refused.to_string().contains("no room for it"), "{refused}");
    assert_eq!(h.blobs.read_blob(&photo).unwrap(), None);

    exec(&mut h.db, r#"DROP TRIGGER "refuse_document""#);
    assert_eq!(h.seed(&mut source, &input).attachments_written, 1);
    assert!(h.blobs.read_blob(&photo).unwrap().is_some());
}

#[test]
fn a_trash_folder_is_found_by_its_slot_and_by_its_id() {
    let slot = derive_organization_trash_system_slot("org-1");
    let derived = derive_system_container_id("root-1", &slot);
    for (case, id, system_slot) in [
        ("made by another device", "ctr-trash", Some(slot.as_str())),
        ("known without its slot", derived.as_str(), None),
    ] {
        let (mut h, key) = V9LocalHarness::root_only("seed-trash-folder", "trash.db", 114, 74);
        let folder = ContainerRecord {
            parent_id: Some("root-1".to_owned()),
            system_slot: system_slot.map(str::to_owned),
            display_name: Some("My own name".to_owned()),
            ..ContainerRecord::new(id, "org-1", "admin", NOW)
        };
        upsert_container(&mut h.db, &folder).unwrap();
        let input = v9_local_input(&key, "device-1");
        let found = ensure_trash_container_local(&mut h.db, &input, NOW).unwrap();
        assert_eq!(found, id, "{case}");
        let kept = get_container(&mut h.db, id).unwrap();
        assert_eq!(kept, Some(folder), "{case}");
    }
}

#[test]
fn a_document_projection_without_its_hashes_is_refused() {
    let projection = json!({
        "contentKeyBundle": { "contentKeyEpoch": 2 },
        "documentManifest": { "manifestHash": "manifest-1" },
        "documentKekTargets": { "documentKeyTargetHash": "target-1" },
    });
    let frontier = build_frontier_from_doc_projection("doc-1", &projection, None).unwrap();
    assert_eq!(frontier.expected_link_set_manifest_hash, "manifest-1");
    assert_eq!(frontier.expected_target_hash, "target-1");

    for (object, field) in [
        ("documentManifest", "manifestHash"),
        ("documentKekTargets", "documentKeyTargetHash"),
    ] {
        for bad in [Value::Null, json!(7), json!("")] {
            let mut damaged = projection.clone();
            damaged[object][field] = bad;
            let refused = build_frontier_from_doc_projection("doc-1", &damaged, None).unwrap_err();
            let named = format!("doc projection missing {object}.{field}");
            assert!(refused.to_string().contains(&named), "{refused}");
        }
    }
}

#[test]
fn an_accepted_organization_policy_is_what_the_next_one_follows() {
    let mut rng = TestRng(61);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let (owner, owner_target) = owner_roster_entries(&alice);
    let group_key = GroupMetadataKey {
        organization_id: "org-1",
        container_id: "ctr-root",
        container_key_epoch_id: "epoch-root-1",
        key_material: &[9_u8; 32],
    };
    let owner_key = [5_u8; 32];
    let mut ctx = make_roster_ctx(
        &mut rng,
        &alice,
        &owner_key,
        &owner,
        &owner_target,
        group_key,
    );
    let mut group_head = ctx.member_group_policy.head.clone();
    group_head.version += 1;
    // The current policy names an admin who has left, so the next one has a new key.
    let admins = ctx.organization_policy.projection.clone();
    ctx.organization_policy.projection[0].identity_bundle_fingerprint = "f".repeat(64);
    let before = ctx.organization_policy.clone();
    let next = NextOrganizationPolicy::sign(&mut rng, &ctx, &group_head, &admins, None).unwrap();
    assert_eq!(ctx.organization_policy, before, "signing changes nothing");
    let (head, request) = (next.signed.head.clone(), next.signed.request_json.clone());
    next.accept(&mut ctx).unwrap();
    let accepted = &ctx.organization_policy;
    assert_eq!(accepted.head, head);
    assert_eq!(accepted.head.version, before.head.version + 1);
    assert_eq!(
        request["state"]["encapsulationPublicKey"],
        accepted.encapsulation_public_key.as_str()
    );
    assert_ne!(
        accepted.encapsulation_public_key,
        before.encapsulation_public_key
    );
    assert_eq!(
        request["encryptedPayload"]["ciphertext"],
        accepted.payload_ciphertext.as_str()
    );
    assert_ne!(accepted.payload_ciphertext, before.payload_ciphertext);
    let envelopes = extract_member_envelopes(&request).unwrap();
    assert_eq!(accepted.member_envelopes, envelopes);
    assert_ne!(accepted.member_envelopes, before.member_envelopes);
    assert_eq!(accepted.projection, before.projection);

    // A commit sends the policy that follows it, and takes over its admins.
    let signed_group = SignedPrincipalPolicyOutput {
        head: group_head,
        request_json: json!({ "group": "members" }),
        principal_secret_key: None,
    };
    let clock = FixedClock(1_775_001_600_000);
    let mut http = DynamicMockHttp::new(|_| status_resp(200, &json!({ "ok": true })));
    let mut client = make_admin_client(&mut http, &clock);
    let _ = commit_group_policy_with_org_successor(
        None::<&mut NativeSqliteConnection>,
        &mut client,
        &mut rng,
        "grp-members",
        Some(&admins),
        &signed_group,
        &mut ctx,
    )
    .unwrap();
    assert_eq!(ctx.organization_policy.projection, admins);
    assert_eq!(ctx.organization_policy.head.version, head.version + 1);
    let sent = http.requests[0].body.as_ref().unwrap();
    assert_eq!(
        sent["organizationPolicy"]["state"]["prevStateHash"],
        head.state_hash.as_str()
    );
}
