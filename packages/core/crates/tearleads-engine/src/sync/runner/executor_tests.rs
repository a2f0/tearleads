//! Focused unit tests for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`]
//! signer registration, terminal purge guards, and root-lane parent rules.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::VecDeque;
use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::container_restorations::list_owed_container_restorations;
use tearleads_client::repos::containers::{TombstoneReason, get_container};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::test_support::{FixedClock, TestRng};

use crate::sync::crawl::container_restorations::containers_batch_entry::LatePages;
use crate::sync::crawl::containers_apply::{
    PageApplication, ParentLanePageApplyOptions, apply_parent_lane_page,
};
use crate::sync::crawl::containers_types::{
    ContainerSummaryWire, ContainerTombstoneWire, ParentLaneCrawlOutcome,
};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::hex_lower;
use crate::sync::ids::DocumentId;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::transport::coordinator::{
    AttachmentSyncTarget, DocumentSyncTarget, SyncLaneExecutor, SyncLanePorts,
};
use crate::sync::transport::http::SyncHttpClient;

struct UnusedHttp(VecDeque<HttpResponse>);
impl HttpPort for UnusedHttp {
    fn send(&mut self, _req: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.0
            .pop_front()
            .ok_or_else(|| PortError::Io("unexpected HTTP request".to_owned()))
    }
}

fn make_author(seed_byte: u8) -> ContainerMutationAuthor {
    let (pk, sk) = ml_dsa87_keygen(&[seed_byte; 32]).unwrap();
    ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: "dev-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    }
}

#[test]
fn register_trusted_signer_rejects_mismatched_fingerprint_and_accepts_chain() {
    let author = make_author(1);
    let mut exec = DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "note", 42);

    let (root_pk, _root_sk) = ml_dsa87_keygen(&[2; 32]).unwrap();
    let (dev_pk, _dev_sk) = ml_dsa87_keygen(&[3; 32]).unwrap();
    let (revoked_pk, _revoked_sk) = ml_dsa87_keygen(&[4; 32]).unwrap();
    let root_fp = hex_lower(&sha256_bytes(&root_pk));
    let dev_fp = hex_lower(&sha256_bytes(&dev_pk));
    let revoked_fp = hex_lower(&sha256_bytes(&revoked_pk));

    let bad = exec.register_trusted_signer_key(
        WriterKeyIdentity::new("u2", "d2", &"0".repeat(64)),
        dev_pk.clone(),
    );
    assert!(bad.is_err());

    let device_uuid = "11111111-2222-3333-4444-555555555555";
    let revoked_uuid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    let head_hash = "c".repeat(64);
    let chain = UserDeviceChain {
        user_id: "u2".to_owned(),
        root_signing_key_fingerprint: root_fp.clone(),
        root_recovery_key_fingerprint: "a".repeat(64),
        head_version: 2.0,
        head_key_epoch: 1.0,
        head_user_encryption_key_fingerprint: "b".repeat(64),
        head_state_hash: Some(head_hash.clone()),
        devices: vec![
            ChainDevice {
                device_id: device_uuid.to_owned(),
                signing_key_fingerprint: dev_fp.clone(),
                encapsulation_key_fingerprint: "d".repeat(64),
                added_at: "2026-04-07T00:00:00.000Z".to_owned(),
                active: true,
                signing_public_key: HeldSigningKey::Bytes(dev_pk),
            },
            ChainDevice {
                device_id: revoked_uuid.to_owned(),
                signing_key_fingerprint: revoked_fp.clone(),
                encapsulation_key_fingerprint: "e".repeat(64),
                added_at: "2026-04-07T00:00:00.000Z".to_owned(),
                active: false,
                signing_public_key: HeldSigningKey::Bytes(revoked_pk),
            },
        ],
        key_epoch_fingerprints: vec!["b".repeat(64)],
    };
    exec.register_trusted_user_chain(&root_pk, chain).unwrap();
    for root_name in [format!("signing-key:{root_fp}"), "root".to_owned()] {
        assert!(
            exec.signer_public_keys()
                .contains_key(&WriterKeyIdentity::new("u2", &root_name, &root_fp))
        );
    }
    let canonical_dev = device_signer_name(device_uuid, &head_hash).unwrap();
    assert!(
        exec.signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u2", &canonical_dev, &dev_fp))
    );
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u2", device_uuid, &dev_fp)),
        "active device must bind to device:<id>:<state_hash>, never bare device_id"
    );
    let canonical_revoked = device_signer_name(revoked_uuid, &head_hash).unwrap();
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new(
                "u2",
                &canonical_revoked,
                &revoked_fp
            )),
        "removed/inactive device must never be registered under current head signer name"
    );
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u2", revoked_uuid, &revoked_fp)),
        "removed/inactive device must never be registered as an active trusted signer"
    );
}

#[test]
fn executor_refuses_sync_and_attachments_for_terminally_purged_document() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let _ = record_document_purge_checkpoint(
        &mut storage,
        &DocumentPurgeCheckpoint {
            document_id: "doc-purged".to_owned(),
            organization_id: "org-1".to_owned(),
            document_manifest_hash: "1".repeat(64),
            purge_event_hash: "2".repeat(64),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();

    let mut exec =
        DefaultSyncLaneExecutor::new(make_author(5), CallerUnwrapKeys::default(), "note", 77);
    let mut http = UnusedHttp(VecDeque::new());
    let clock = FixedClock(1_000);
    let mut client = SyncHttpClient::new("https://api.example.test", &mut http, &clock).unwrap();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(9);
    let mut blobs = MemoryBlobStore::new();
    let mut held = HeldProjectionCitations::default();

    let doc_err = <DefaultSyncLaneExecutor as SyncLaneExecutor<
        NativeSqliteConnection,
        UnusedHttp,
        MemoryBlobStore,
        PureRustBulkCrypto,
        FixedClock,
        TestRng,
    >>::sync_document(
        &mut exec,
        SyncLanePorts {
            storage: &mut storage,
            client: &mut client,
            crypto: &crypto,
            rng: &mut rng,
            held_citations: &mut held,
        },
        DocumentSyncTarget {
            app_kind: "note",
            local_id: "local-1",
            document_id: DocumentId::new("doc-purged"),
            now_iso: "2026-04-07T00:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(doc_err.to_string().contains("terminally purged"));

    let att_err = exec
        .sync_attachments(
            SyncLanePorts {
                storage: &mut storage,
                client: &mut client,
                crypto: &crypto,
                rng: &mut rng,
                held_citations: &mut held,
            },
            &mut blobs,
            AttachmentSyncTarget {
                local_id: "local-1",
                document_id: DocumentId::new("doc-purged"),
                now_iso: "2026-04-07T00:00:00.000Z",
            },
        )
        .unwrap_err();
    assert!(att_err.to_string().contains("terminally purged"));
    assert_eq!(exec.stats().document_syncs_run, 0);
    assert_eq!(exec.stats().attachment_syncs_run, 0);
}

fn make_summary(id: &str, parent_id: Option<&str>, access: &str) -> ContainerSummaryWire {
    ContainerSummaryWire {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: parent_id.map(str::to_owned),
        effective_access_level: access.to_owned(),
        metadata_document_id: format!("meta-{id}"),
        system_slot: None,
        has_child_containers: false,
        metadata_update_count: 0,
        created_at: "2026-04-07T00:00:00.000Z".to_owned(),
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    }
}

fn make_tomb(
    id: &str,
    parent: Option<&str>,
    reason: TombstoneReason,
    ts: &str,
) -> ContainerTombstoneWire {
    ContainerTombstoneWire {
        container_id: id.to_owned(),
        parent_id: parent.map(str::to_owned),
        reason,
        updated_at: ts.to_owned(),
    }
}

fn apply_lane_res(
    db: &mut NativeSqliteConnection,
    parent: Option<&str>,
    items: &[ContainerSummaryWire],
    tombs: &[ContainerTombstoneWire],
    rev: &str,
    ts: &str,
) -> Result<PageApplication, crate::sync::SyncError> {
    let lane = ContainerSyncLane::Parent(parent.map(str::to_owned));
    let paused = StringSet::new();
    let opts = ParentLanePageApplyOptions {
        lane_key: &lane,
        expected_parent_id: parent,
        next_watermark: None,
        revalidation_revision: rev,
        now_iso: ts,
        skip_watermark_write: false,
        paused_org_ids: &paused,
        extra_preserved_root_ids: &paused,
        removals_at_request: None,
        late_pages: LatePages::AskAgain(0),
    };
    apply_parent_lane_page(
        db,
        &opts,
        items,
        tombs,
        &mut ParentLaneCrawlOutcome::default(),
        &mut Vec::new(),
    )
}

fn apply_lane_ok(
    db: &mut NativeSqliteConnection,
    parent: Option<&str>,
    items: &[ContainerSummaryWire],
    tombs: &[ContainerTombstoneWire],
    rev: &str,
    ts: &str,
) {
    let applied = apply_lane_res(db, parent, items, tombs, rev, ts).unwrap();
    assert_eq!(applied, PageApplication::Applied);
}

#[test]
fn root_lane_accepts_cross_page_child_and_fences_all_descendants_on_parent_tombstone() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    let p1 = [
        make_summary("local-root", None, "admin"),
        make_summary("moved-root", None, "admin"),
        make_summary("shared-sub", Some("inaccessible-alice-root"), "write"),
    ];
    apply_lane_ok(&mut db, None, &p1, &[], "rev-1", "2026-04-07T00:00:00.000Z");
    // Hydrate an ordinary child AND move `moved-root` (sticky `root_lane_member = true`) under `local-root`.
    apply_lane_ok(
        &mut db,
        Some("local-root"),
        &[
            make_summary("ordinary-child", Some("local-root"), "admin"),
            make_summary("moved-root", Some("local-root"), "admin"),
        ],
        &[],
        "rev-1b",
        "2026-04-07T00:00:30.000Z",
    );
    assert!(
        get_container(&mut db, "moved-root")
            .unwrap()
            .unwrap()
            .root_lane_member
    );

    // Page N: promoted shared child arrives BEFORE `local-root`'s tombstone on page N+1.
    apply_lane_ok(
        &mut db,
        None,
        &[make_summary("promoted-child", Some("local-root"), "write")],
        &[],
        "rev-2",
        "2026-04-07T00:01:00.000Z",
    );
    assert!(
        get_container(&mut db, "promoted-child")
            .unwrap()
            .unwrap()
            .root_lane_member
    );

    // Page N+1: parent tombstone fences EVERY cached descendant — including sticky
    // `root_lane_member = true` children — preserving `ContainerTombstoneRecovery.tla`.
    let tombs = [
        make_tomb(
            "local-root",
            None,
            TombstoneReason::AccessRevoked,
            "2026-04-07T00:02:00.000Z",
        ),
        make_tomb(
            "shared-sub",
            Some("inaccessible-alice-root"),
            TombstoneReason::AccessRevoked,
            "2026-04-07T00:02:00.000Z",
        ),
    ];
    apply_lane_ok(
        &mut db,
        None,
        &[],
        &tombs,
        "rev-3",
        "2026-04-07T00:02:00.000Z",
    );
    for id in [
        "local-root",
        "ordinary-child",
        "moved-root",
        "promoted-child",
        "shared-sub",
    ] {
        assert!(
            get_container(&mut db, id).unwrap().is_none(),
            "{id} must be quarantined"
        );
    }

    // A listing of `promoted-child` lifts no fence. It asks for the folder's signed
    // state, and keeps that the root lane named it.
    apply_lane_ok(
        &mut db,
        None,
        &[make_summary("promoted-child", Some("local-root"), "write")],
        &[],
        "rev-4",
        "2026-04-07T00:03:00.000Z",
    );
    assert!(get_container(&mut db, "promoted-child").unwrap().is_none());
    let owed = list_owed_container_restorations(&mut db).unwrap();
    assert_eq!(owed.len(), 1);
    assert_eq!(owed[0].container_id, "promoted-child");
    assert!(owed[0].root_lane);
}

fn apply_lane_err(
    db: &mut NativeSqliteConnection,
    parent_id: Option<&str>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
    rev: &str,
    ts: &str,
) -> String {
    apply_lane_res(db, parent_id, items, tombstones, rev, ts)
        .unwrap_err()
        .to_string()
}

#[test]
fn root_lane_accepts_directly_granted_nested_child_and_refuses_self_parent() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    // Owner holds direct grants on both root and a nested shared folder on the
    // same root-lane page (`listContainerRows.ts` / `containerEvents.ts`).
    apply_lane_ok(
        &mut db,
        None,
        &[
            make_summary("page-parent", None, "admin"),
            make_summary("direct-child", Some("page-parent"), "write"),
        ],
        &[],
        "rev-0",
        "2026-04-07T00:03:00.000Z",
    );
    assert!(
        get_container(&mut db, "direct-child")
            .unwrap()
            .unwrap()
            .root_lane_member
    );
    // Same-page self-parenting container item or tombstone is still refused.
    assert!(
        apply_lane_err(
            &mut db,
            None,
            &[make_summary("loop-ctr", Some("loop-ctr"), "admin")],
            &[],
            "rev-1",
            "2026-04-07T00:03:30.000Z"
        )
        .contains("cites itself as parentId")
    );
    assert!(
        apply_lane_err(
            &mut db,
            None,
            &[],
            &[make_tomb(
                "loop-tomb",
                Some("loop-tomb"),
                TombstoneReason::Deleted,
                "2026-04-07T00:04:00.000Z"
            )],
            "rev-2",
            "2026-04-07T00:04:00.000Z"
        )
        .contains("cites itself as parentId")
    );
    // Same-page tombstoned parent + promoted shared child is accepted.
    apply_lane_ok(
        &mut db,
        None,
        &[make_summary(
            "promoted-shared-child",
            Some("revoked-parent"),
            "write",
        )],
        &[make_tomb(
            "revoked-parent",
            None,
            TombstoneReason::AccessRevoked,
            "2026-04-07T00:05:00.000Z",
        )],
        "rev-3",
        "2026-04-07T00:05:00.000Z",
    );
    assert!(
        get_container(&mut db, "promoted-shared-child")
            .unwrap()
            .unwrap()
            .root_lane_member
    );
    // Non-root parent lanes still strictly reject mismatched parentId.
    assert!(
        apply_lane_err(
            &mut db,
            Some("other-parent"),
            &[make_summary(
                "shared-sub",
                Some("inaccessible-alice-root"),
                "write"
            )],
            &[],
            "rev-4",
            "2026-04-07T00:06:00.000Z"
        )
        .contains("disagrees with requested parent lane")
    );
}
