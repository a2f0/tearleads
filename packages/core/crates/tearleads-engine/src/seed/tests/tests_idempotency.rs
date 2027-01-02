#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, StoragePort};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::history::get_history_checkpoint;
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::SyncLanePorts;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_ctx, make_root_plan,
    make_system_folder_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{SYNC_REFUSALS_NAMESPACE, derive_seed_local_id};
use super::refusals::{
    SeedReadOnlyCollaboratorInput, SeedReadOnlyCollaboratorResult,
    SeedSyncRefusalsOwnerRemoteResult, seed_read_only_collaborator_refusal_share,
};
use super::roster::{MemberRegistrar, RegisteredSeedMember};
use super::tests_online_helpers::{
    OwnerRefusalsRunSpec, accept_folder_change, handle_container_query_http,
    handle_create_container_with_meta_http, run_owner_refusals_remote,
};
use super::tests_online_resume::{doc_create_ack, handle_document_sync_ack};
use super::tests_refusals::seed_owner_trash_container;

struct RefusalServerState {
    projections: BTreeMap<String, Value>,
    calls: Vec<String>,
}

fn handle_idempotent_refusal_http(
    state: &RefCell<RefusalServerState>,
    req: &HttpRequest,
) -> HttpResponse {
    let mut st = state.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        st.calls.push("query-containers".to_owned());
        return handle_container_query_http(req, &st.projections);
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        st.calls.push("create-container".to_owned());
        return handle_create_container_with_meta_http(req, &mut st.projections, None, None);
    }
    if req.url.ends_with("/share") {
        st.calls.push("share-container".to_owned());
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(200, &accept_folder_change(&body, &mut st.projections));
    }
    if req.url.ends_with("/move") {
        st.calls.push("move-container".to_owned());
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(200, &accept_folder_change(&body, &mut st.projections));
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        st.calls.push("sync-metadata".to_owned());
        return handle_document_sync_ack(req);
    }
    if req.url.ends_with("/documents") {
        st.calls.push("create-document".to_owned());
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    panic!("unexpected scripted URL: {}", req.url);
}

struct IdemRefusalActors<'a> {
    owner: &'a UserActor,
    collab: &'a UserActor,
    root_proj: &'a Value,
    trash_proj: &'a Value,
    collab_root_proj: &'a Value,
}

struct IdemCollabRegistrar(UserActor);

impl MemberRegistrar for IdemCollabRegistrar {
    fn register_member(&mut self, _recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        Ok(RegisteredSeedMember {
            created: false,
            user_id: self.0.author.signer_user_id.clone(),
            organization_id: self.0.author.organization_id.clone(),
            device_id: self.0.author.signer_device_id.clone(),
            signing_public_key: self.0.author.signer_public_key.clone(),
            encapsulation_public_key: self.0.target.public_key.clone(),
            user_encryption_public_key: self.0.target.public_key.clone(),
            user_device_state_hash: self.0.target.user_device_state_hash.clone(),
            user_key_epoch: u64::from(self.0.target.user_key_epoch),
        })
    }
}

struct IdemRefusalStores<'a, S> {
    owner_db: &'a mut S,
    collab_db: &'a mut S,
    owner_held: &'a mut HeldProjectionCitations,
    collab_held: &'a mut HeldProjectionCitations,
}

impl<S: StoragePort> IdemRefusalStores<'_, S> {
    fn run_pass<H: tearleads_client::ports::HttpPort>(
        &mut self,
        client: &mut SyncHttpClient<'_, H, FixedClock>,
        rng: &mut TestRng,
        actors: &IdemRefusalActors<'_>,
        registrar: &mut IdemCollabRegistrar,
    ) -> (
        SeedSyncRefusalsOwnerRemoteResult,
        SeedReadOnlyCollaboratorResult,
    ) {
        let crypto = PureRustBulkCrypto;
        let empty_groups = StringMap::new();
        let owner_res = run_owner_refusals_remote(
            self.owner_db,
            client,
            rng,
            self.owner_held,
            &OwnerRefusalsRunSpec {
                owner: actors.owner,
                root_projection: actors.root_proj,
                trash_projection: actors.trash_proj,
                signing_private_key: &[21_u8; 32],
            },
        );
        let collab_keys = actors.collab.caller_keys();
        let collab_targets = StringMap::from([
            ("user-collab".to_owned(), actors.collab.target.clone()),
            ("user-owner".to_owned(), actors.owner.target.clone()),
        ]);
        let collab_signers = signer_keys_for(&[actors.collab]);
        let collab_ctx = make_ctx(
            actors.collab,
            &collab_keys,
            &collab_targets,
            &empty_groups,
            &collab_signers,
        );
        let mut collaborator_known_keks = StringMap::new();
        let mut collab_lane =
            SyncLanePorts::new(self.collab_db, client, &crypto, rng, self.collab_held);
        let collab_input = SeedReadOnlyCollaboratorInput {
            owner_signing_private_key: &[21_u8; 32],
            owner_target: &actors.owner.target,
            collab_root_id: "ctr-collab-root",
            collab_root_projection: actors.collab_root_proj,
            collab_signing_private_key: &[22_u8; 32],
            collab_mutation_ctx: &collab_ctx,
        };
        let collab_res = seed_read_only_collaborator_refusal_share(
            &mut collab_lane,
            registrar,
            &collab_input,
            &mut collaborator_known_keks,
        )
        .unwrap();
        (owner_res, collab_res)
    }
}

#[test]
fn remote_sync_refusals_owner_and_collaborator_are_idempotent_on_rerun() {
    let dir = TempTestDir::new("seed-refusals-remote-idem");
    let mut db = open_chacha_db(&dir, "idem.db", 81);
    let mut collab_db = open_chacha_db(&dir, "collab-idem.db", 85);
    let mut rng = TestRng(83);
    let clock = FixedClock(1_775_001_600_000);
    let owner = UserActor::new(&mut rng, "org-owner", "user-owner", "dev-owner");
    let collab = UserActor::new(&mut rng, "org-collab", "user-collab", "dev-collab");

    let root = make_root_plan(&mut rng, "org-owner", "ctr-root", &owner);
    let slot = super::deterministic::derive_organization_trash_system_slot("org-owner");
    let trash = make_system_folder_plan(&mut rng, &root, "ctr-trash", &slot, &owner);
    let collab_root = make_root_plan(&mut rng, "org-collab", "ctr-collab-root", &collab);
    seed_owner_trash_container(&mut db);
    seed_container(&mut collab_db, "ctr-collab-root", "org-collab", None, true);

    let initial_projs = BTreeMap::from([
        ("ctr-root".to_owned(), root.writer_projection.clone()),
        ("ctr-trash".to_owned(), trash.writer_projection.clone()),
        (
            "ctr-collab-root".to_owned(),
            collab_root.writer_projection.clone(),
        ),
    ]);
    let srv = RefCell::new(RefusalServerState {
        projections: initial_projs,
        calls: Vec::new(),
    });
    let mut http = DynamicMockHttp::new(|req| handle_idempotent_refusal_http(&srv, req));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut registrar = IdemCollabRegistrar(UserActor::new(
        &mut rng,
        "org-collab",
        "user-collab",
        "dev-collab",
    ));
    let mut owner_held = HeldProjectionCitations::default();
    let mut collab_held = HeldProjectionCitations::default();

    let actors = IdemRefusalActors {
        owner: &owner,
        collab: &collab,
        root_proj: &root.writer_projection,
        trash_proj: &trash.writer_projection,
        collab_root_proj: &collab_root.writer_projection,
    };
    let (first_owner, first_collab, second_owner, second_collab) = {
        let mut stores = IdemRefusalStores {
            owner_db: &mut db,
            collab_db: &mut collab_db,
            owner_held: &mut owner_held,
            collab_held: &mut collab_held,
        };
        let (first_owner, first_collab) =
            stores.run_pass(&mut client, &mut rng, &actors, &mut registrar);
        srv.borrow_mut().calls.clear();
        let (second_owner, second_collab) =
            stores.run_pass(&mut client, &mut rng, &actors, &mut registrar);
        (first_owner, first_collab, second_owner, second_collab)
    };

    assert_eq!(second_owner, first_owner);
    assert_eq!(second_collab, first_collab);
    let guide_local =
        derive_seed_local_id(&[21_u8; 32], SYNC_REFUSALS_NAMESPACE, "ctr-root/note/guide").unwrap();
    assert!(
        get_history_checkpoint(&mut db, "documents", &guide_local)
            .unwrap()
            .is_some()
    );
    assert!(
        get_document_projection(&mut db, &guide_local)
            .unwrap()
            .is_some()
    );
    let rerun_calls = srv.borrow().calls.clone();
    assert!(
        rerun_calls.iter().all(|c| c == "query-containers"),
        "expected only read-only projection queries on rerun, got: {rerun_calls:?}"
    );
}
