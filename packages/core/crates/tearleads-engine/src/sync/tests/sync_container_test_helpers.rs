#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpPort, HttpRequest, HttpResponse, PortError, RngPort,
};
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
    compute_container_key_epoch_hash, derive_principal_recipient_key_epoch_id,
};
use crate::sync::document_sync_wire::WriterKeyIdentity;
use crate::sync::hex_lower;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::mutations::{
    CallerUnwrapKeys, ChildContainerCreateInput, ContainerCreatePlan, ContainerMutationAuthor,
    ContainerMutationContext, ContainerRotationPlan, ContainerRotationPlanInput,
    GroupPrincipalPolicyRef, UserEncryptionTarget, build_child_container_create_plan,
    build_container_rekey_plan, build_root_container_create_plan,
    derive_container_manifest_from_state, derive_document_link_set_manifest_from_state,
};
use crate::sync::projections_wire::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) struct SplitMixRng(pub(crate) u64);

impl RngPort for SplitMixRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for chunk in dest.chunks_mut(8) {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            let bytes = (z ^ (z >> 31)).to_le_bytes();
            for (slot, &b) in chunk.iter_mut().zip(bytes.iter()) {
                *slot = b;
            }
        }
        Ok(())
    }
}

pub(crate) struct RecordedRequest {
    pub(crate) url: String,
    pub(crate) body: Option<Value>,
}

pub(crate) struct DynamicMockHttp<F> {
    handler: F,
    pub(crate) requests: Vec<RecordedRequest>,
}

impl<F> DynamicMockHttp<F>
where
    F: FnMut(&HttpRequest) -> HttpResponse,
{
    pub(crate) fn new(handler: F) -> Self {
        Self {
            handler,
            requests: Vec::new(),
        }
    }
}

impl<F> HttpPort for DynamicMockHttp<F>
where
    F: FnMut(&HttpRequest) -> HttpResponse,
{
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let parsed = (!request.body.is_empty())
            .then(|| serde_json::from_slice::<Value>(&request.body).ok())
            .flatten();
        self.requests.push(RecordedRequest {
            url: request.url.clone(),
            body: parsed,
        });
        Ok((self.handler)(request))
    }
}

pub(crate) fn authed_mock_client<'a, H: HttpPort + ?Sized>(
    http: &'a mut H,
    clock: &'a FixedClock,
) -> SyncHttpClient<'a, H, FixedClock> {
    let mut client = SyncHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

pub(crate) struct UserActor {
    pub(crate) author: ContainerMutationAuthor,
    pub(crate) target: UserEncryptionTarget,
    pub(crate) kem_sk: Zeroizing<Vec<u8>>,
}

impl UserActor {
    pub(crate) fn new(rng: &mut TestRng, org_id: &str, user_id: &str, device_id: &str) -> Self {
        let mut dsa_seed = [0_u8; 32];
        rng.fill_bytes(&mut dsa_seed).unwrap();
        let (verify_key, signing_key) = ml_dsa87_keygen(&dsa_seed).unwrap();
        let mut kem_seed = [0_u8; 64];
        rng.fill_bytes(&mut kem_seed).unwrap();
        let (encap_key, decap_key) = ml_kem1024_keygen(&kem_seed).unwrap();
        let fp = hex_lower(&sha256_bytes(&encap_key));
        let state_hash = hex_lower(&sha256_bytes(format!("dev-head:{user_id}").as_bytes()));
        Self {
            author: ContainerMutationAuthor {
                organization_id: org_id.to_owned(),
                signer_user_id: user_id.to_owned(),
                signer_device_id: device_id.to_owned(),
                signer_public_key: verify_key,
                signer_secret_key: Zeroizing::new(signing_key),
            },
            target: UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: state_hash,
                user_key_epoch: 1,
                public_key: encap_key,
                key_fingerprint: fp,
            },
            kem_sk: Zeroizing::new(decap_key),
        }
    }

    pub(crate) fn caller_keys(&self) -> CallerUnwrapKeys {
        let mut keys = CallerUnwrapKeys::default();
        keys.user_secret_keys_by_fingerprint
            .insert(self.target.key_fingerprint.clone(), self.kem_sk.clone());
        keys
    }
}

pub(crate) fn make_group_policy(
    rng: &mut TestRng,
    group_id: &str,
    members: &[&str],
) -> (GroupPrincipalPolicyRef, Zeroizing<Vec<u8>>, String) {
    let mut kem_seed = [0_u8; 64];
    rng.fill_bytes(&mut kem_seed).unwrap();
    let (pk, sk) = ml_kem1024_keygen(&kem_seed).unwrap();
    let fp = hex_lower(&sha256_bytes(&pk));
    let state_hash = hex_lower(&sha256_bytes(format!("grp-head:{group_id}").as_bytes()));
    let ep_id = derive_principal_recipient_key_epoch_id("group", group_id, 1, &state_hash);
    let pol = GroupPrincipalPolicyRef {
        principal_id: group_id.to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash,
        key_fingerprint: fp,
        encapsulation_public_key_b64: encode_canonical_base64(&pk),
        member_user_ids: members.iter().map(|s| (*s).to_owned()).collect(),
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads: Vec::new(),
    };
    (pol, Zeroizing::new(sk), ep_id)
}

pub(crate) fn make_root_plan(
    rng: &mut TestRng,
    org_id: &str,
    container_id: &str,
    alice: &UserActor,
) -> ContainerCreatePlan {
    make_named_root_plan(
        rng,
        org_id,
        container_id,
        &format!("meta-{container_id}"),
        alice,
    )
}

/// A root folder whose signed head names `name_document_id` as its name.
pub(crate) fn make_named_root_plan(
    rng: &mut TestRng,
    org_id: &str,
    container_id: &str,
    name_document_id: &str,
    alice: &UserActor,
) -> ContainerCreatePlan {
    build_root_container_create_plan(
        rng,
        container_id,
        name_document_id,
        org_id,
        &alice.author,
        &alice.target,
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap()
}

/// A system folder under `parent`, with its role in the signed head.
pub(crate) fn make_system_folder_plan(
    rng: &mut TestRng,
    parent: &ContainerCreatePlan,
    container_id: &str,
    system_slot: &str,
    alice: &UserActor,
) -> ContainerCreatePlan {
    make_system_folder_plan_in(
        rng,
        &parent.writer_projection,
        container_id,
        system_slot,
        alice,
    )
}

pub(crate) fn make_system_folder_plan_in(
    rng: &mut TestRng,
    parent_projection: &Value,
    container_id: &str,
    system_slot: &str,
    alice: &UserActor,
) -> ContainerCreatePlan {
    build_child_container_create_plan(
        &PureRustBulkCrypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some(container_id),
            metadata_document_id: Some(&format!("meta-{container_id}")),
            system_slot: Some(system_slot),
            parent_projection,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: &alice.caller_keys(),
            group_policies: &StringMap::new(),
            checkpoints: &RecipientCheckpoints::none(),
            known_keks: &StringMap::new(),
            signed_at: "2026-04-01T00:00:00.000Z",
        },
    )
    .unwrap()
}

/// The link set that a create request signs: event hash, manifest hash and the full bundle.
pub(crate) fn build_doc_link_set_manifest_bundle(req: &Value) -> (String, String, Value) {
    let ev = &req["event"];
    let body = &req["body"];
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(ev).unwrap()).unwrap(),
    ));
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": ev["objectId"],
        "organizationId": ev["organizationId"],
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": ev_hash,
        "linkedContainerIds": [body["containerId"]],
    }))
    .unwrap();
    let full = json!({
        "event": { "body": body, "event": ev, "eventHash": ev_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    (ev_hash, derived.manifest_hash, full)
}

pub(crate) fn ack_from_mutation_request(
    req: &Value,
    prev_state: Option<&Value>,
    prev_keyring: Option<&Value>,
    parent_id: Option<&str>,
    system_slot: Option<&str>,
) -> Value {
    let (body, event, key_epoch) = (&req["body"], &req["event"], &req["keyEpoch"]);
    let ev_str = serde_json::to_string(event).unwrap();
    let event_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&ev_str).unwrap(),
    ));
    let cid = event["objectId"].as_str().unwrap();
    let oid = event["organizationId"].as_str().unwrap();
    let epoch = prev_state.map_or(1, |s| s["epoch"].as_u64().unwrap() + 1);
    let (grants, pheads, uheads, eff_parent_id, eff_parent_hash, meta_doc_id) =
        next_state_fields_for_event(body, prev_state);
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": cid,
        "organizationId": oid,
        "epoch": epoch,
        "previousManifestHash": event["previousManifestHash"],
        "eventHash": event_hash,
        "parentContainerId": eff_parent_id,
        "parentManifestHash": eff_parent_hash,
        "metadataDocumentId": meta_doc_id,
        "systemSlot": system_slot,
        "containerKeyEpochId": body["containerKeyEpochId"],
        "containerKeyPublicKey": body["containerKeyPublicKey"],
        "directGrants": grants,
        "referencedPrincipalHeads": pheads,
        "referencedUserDeviceHeads": uheads,
    }))
    .unwrap();
    let full = json!({
        "event": { "body": body, "event": event, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let bundle_digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap())
            .unwrap();
    let targets: Vec<Value> = req["wraps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| {
            json!({
                "recipientKind": w["recipientKind"],
                "recipientId": w["recipientId"],
                "recipientKeyEpochId": w["recipientKeyEpochId"],
                "recipientKeyFingerprint": w["recipientKeyFingerprint"],
            })
        })
        .collect();
    let kr_val = if req["keyring"].is_null() {
        prev_keyring
    } else {
        Some(&req["keyring"])
    };
    json!({
        "bundleDigest": bundle_digest,
        "containerId": cid,
        "organizationId": oid,
        "parentId": parent_id.map(Value::from).unwrap_or(eff_parent_id),
        "systemSlot": system_slot,
        "manifestHead": { "epoch": epoch, "manifestHash": derived.manifest_hash },
        "eventHash": event_hash,
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
        "containerKek": {
            "containerKeyEpoch": key_epoch["keyEpoch"],
            "containerKeyEpochId": key_epoch["id"],
            "keyEpochHash": compute_container_key_epoch_hash(key_epoch).unwrap(),
            "keyringHash": kr_val.map(|kr| compute_container_kek_keyring_hash(kr).unwrap()),
            "keyTargetHash": compute_container_kek_recipient_target_hash(&Value::Array(targets)).unwrap(),
            "parentContainerKeyEpochId": key_epoch["parentContainerKeyEpochId"],
        },
    })
}

pub(crate) fn next_state_fields_for_event(
    body: &Value,
    prev_state: Option<&Value>,
) -> (Value, Value, Value, Value, Value, Value) {
    match body["eventType"].as_str().unwrap() {
        "container.create" => (
            body["directGrants"].clone(),
            body["referencedPrincipalHeads"].clone(),
            body["referencedUserDeviceHeads"].clone(),
            body["parentContainerId"].clone(),
            body["parentManifestHash"].clone(),
            body["metadataDocumentId"].clone(),
        ),
        "container.rekey" => {
            let ps = prev_state.unwrap();
            (
                ps["directGrants"].clone(),
                body["referencedPrincipalHeads"].clone(),
                body["referencedUserDeviceHeads"].clone(),
                ps["parentContainerId"].clone(),
                body["parentManifestHash"].clone(),
                ps["metadataDocumentId"].clone(),
            )
        }
        "container.revoke" => {
            let ps = prev_state.unwrap();
            let (st, sid) = (
                body["subjectType"].as_str().unwrap(),
                body["subjectId"].as_str().unwrap(),
            );
            let grants: Vec<Value> = ps["directGrants"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|g| {
                    !(g["subjectType"].as_str() == Some(st) && g["subjectId"].as_str() == Some(sid))
                })
                .cloned()
                .collect();
            let ph: Vec<Value> = ps["referencedPrincipalHeads"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|h| !(st == "group" && h["principalId"].as_str() == Some(sid)))
                .cloned()
                .collect();
            (
                Value::Array(grants),
                Value::Array(ph),
                body["referencedUserDeviceHeads"].clone(),
                ps["parentContainerId"].clone(),
                body["parentManifestHash"].clone(),
                ps["metadataDocumentId"].clone(),
            )
        }
        "container.move" => {
            let ps = prev_state.unwrap();
            (
                ps["directGrants"].clone(),
                ps["referencedPrincipalHeads"].clone(),
                body["referencedUserDeviceHeads"].clone(),
                body["parentContainerId"].clone(),
                body["parentManifestHash"].clone(),
                ps["metadataDocumentId"].clone(),
            )
        }
        "container.grant" => {
            let ps = prev_state.unwrap();
            let g = &body["grant"];
            let (st, sid) = (
                g["subjectType"].as_str().unwrap(),
                g["subjectId"].as_str().unwrap(),
            );
            let mut grants: Vec<Value> = ps["directGrants"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|x| {
                    !(x["subjectType"].as_str() == Some(st) && x["subjectId"].as_str() == Some(sid))
                })
                .cloned()
                .collect();
            grants.push(g.clone());
            let mut ph = ps["referencedPrincipalHeads"].as_array().unwrap().clone();
            if !body["referencedPrincipalHead"].is_null() {
                ph.retain(|h| h["principalId"].as_str() != Some(sid));
                ph.push(body["referencedPrincipalHead"].clone());
            }
            let mut uh = ps["referencedUserDeviceHeads"].as_array().unwrap().clone();
            if !body["referencedUserDeviceHead"].is_null() {
                uh.retain(|h| h["userId"].as_str() != Some(sid));
                uh.push(body["referencedUserDeviceHead"].clone());
            }
            (
                Value::Array(grants),
                Value::Array(ph),
                Value::Array(uh),
                ps["parentContainerId"].clone(),
                ps["parentManifestHash"].clone(),
                ps["metadataDocumentId"].clone(),
            )
        }
        other => panic!("unexpected eventType {other}"),
    }
}

pub(crate) fn signer_keys_for(actors: &[&UserActor]) -> crate::sync::WriterKeyMap {
    let mut map = crate::sync::WriterKeyMap::new();
    for actor in actors {
        let id = WriterKeyIdentity::new(
            &actor.author.signer_user_id,
            &actor.author.signer_device_id,
            &actor.author.signer_key_fingerprint(),
        );
        let _ = map.insert(id, actor.author.signer_public_key.clone());
    }
    map
}

pub(crate) fn make_ctx<'a>(
    actor: &'a UserActor,
    caller_keys: &'a CallerUnwrapKeys,
    user_targets: &'a tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    group_policies: &'a tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    signer_public_keys: &'a crate::sync::WriterKeyMap,
) -> ContainerMutationContext<'a> {
    ContainerMutationContext {
        author: &actor.author,
        caller_keys,
        user_targets,
        user_chain_histories: None,
        group_policies,
        unread_groups: None,
        signer_public_keys,
        signed_access_sink: None,
        now_iso: "2026-04-01T00:00:00.000Z",
    }
}

pub(crate) struct ContainerTestEnv<'a, R = TestRng> {
    pub(crate) db: &'a mut tearleads_sqlite::NativeSqliteConnection,
    pub(crate) rng: &'a mut R,
    pub(crate) held: &'a mut crate::sync::projections_wire::HeldProjectionCitations,
    pub(crate) clock: &'a FixedClock,
}

impl<'a, R> ContainerTestEnv<'a, R> {
    pub(crate) fn new(
        db: &'a mut tearleads_sqlite::NativeSqliteConnection,
        rng: &'a mut R,
        held: &'a mut crate::sync::projections_wire::HeldProjectionCitations,
        clock: &'a FixedClock,
    ) -> Self {
        Self {
            db,
            rng,
            held,
            clock,
        }
    }

    pub(crate) fn parts(
        self,
    ) -> (
        &'a mut tearleads_sqlite::NativeSqliteConnection,
        &'a mut R,
        &'a mut crate::sync::projections_wire::HeldProjectionCitations,
        &'a FixedClock,
    ) {
        (self.db, self.rng, self.held, self.clock)
    }
}

pub(crate) fn status_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "X-Tearleads-Api-Version".to_owned(),
            value: "7".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

pub(crate) struct ContainerCtxBundle {
    pub(crate) alice: UserActor,
    pub(crate) caller_keys: CallerUnwrapKeys,
    pub(crate) user_targets: StringMap<UserEncryptionTarget>,
    pub(crate) group_policies: StringMap<GroupPrincipalPolicyRef>,
    pub(crate) signer_keys: crate::sync::WriterKeyMap,
}

impl ContainerCtxBundle {
    pub(crate) fn alice_only(alice: UserActor) -> Self {
        Self::with_extras(alice, &[], &[], StringMap::new())
    }

    pub(crate) fn with_extras(
        alice: UserActor,
        extra_targets: &[&UserActor],
        extra_signers: &[&UserActor],
        group_policies: StringMap<GroupPrincipalPolicyRef>,
    ) -> Self {
        let caller_keys = alice.caller_keys();
        let mut user_targets = StringMap::new();
        user_targets.insert(alice.target.user_id.clone(), alice.target.clone());
        for actor in extra_targets {
            user_targets.insert(actor.target.user_id.clone(), actor.target.clone());
        }
        let mut signers = Vec::with_capacity(1 + extra_signers.len());
        signers.push(&alice);
        signers.extend_from_slice(extra_signers);
        let signer_keys = signer_keys_for(&signers);
        Self {
            alice,
            caller_keys,
            user_targets,
            group_policies,
            signer_keys,
        }
    }

    pub(crate) fn ctx(&self) -> ContainerMutationContext<'_> {
        make_ctx(
            &self.alice,
            &self.caller_keys,
            &self.user_targets,
            &self.group_policies,
            &self.signer_keys,
        )
    }
}

pub(crate) struct ContainerTestDb {
    pub(crate) db: NativeSqliteConnection,
    pub(crate) known_keks: StringMap<Zeroizing<[u8; 32]>>,
    pub(crate) held: HeldProjectionCitations,
    pub(crate) clock: FixedClock,
    // Keep last so `db` drops and closes SQLite before `TempTestDir` cleans up.
    dir: TempTestDir,
}

impl ContainerTestDb {
    pub(crate) fn new(dir_prefix: &str, db_name: &str, db_seed: u8, clock_ms: u64) -> Self {
        let dir = TempTestDir::new(dir_prefix);
        let db = open_chacha_db(&dir, db_name, db_seed);
        Self {
            db,
            known_keks: StringMap::new(),
            held: HeldProjectionCitations::default(),
            clock: FixedClock(clock_ms),
            dir,
        }
    }

    pub(crate) fn open_extra_db(&self, db_name: &str, db_seed: u8) -> NativeSqliteConnection {
        open_chacha_db(&self.dir, db_name, db_seed)
    }
}

pub(crate) fn alice_bob_root(rng: &mut TestRng) -> (UserActor, UserActor, ContainerCreatePlan) {
    let alice = UserActor::new(rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(rng, "org-1", "ctr-root", &alice);
    (alice, bob, root)
}

pub(crate) fn make_child_plan<R: RngPort>(
    rng: &mut R,
    parent_projection: &Value,
    (container_id, metadata_document_id): (&str, &str),
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> Result<ContainerCreatePlan, SyncError> {
    build_child_container_create_plan(
        &PureRustBulkCrypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some(container_id),
            metadata_document_id: Some(metadata_document_id),
            system_slot: None,
            parent_projection,
            initial_group_grants: &[],
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
}

pub(crate) fn make_rekey_plan<R: RngPort>(
    rng: &mut R,
    projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> ContainerRotationPlan {
    build_container_rekey_plan(
        &PureRustBulkCrypto,
        rng,
        &ContainerRotationPlanInput {
            projection,
            keyring_entries_override: None,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap()
}

pub(crate) fn make_mid_leaf_plans<R: RngPort>(
    rng: &mut R,
    root_projection: &Value,
    ctx: &ContainerMutationContext<'_>,
) -> (ContainerCreatePlan, ContainerCreatePlan) {
    let empty_keks = StringMap::new();
    let mid = make_child_plan(
        rng,
        root_projection,
        ("ctr-mid", "meta-mid"),
        ctx,
        &empty_keks,
    )
    .unwrap();
    let leaf = make_child_plan(
        rng,
        &mid.writer_projection,
        ("ctr-leaf", "meta-leaf"),
        ctx,
        &empty_keks,
    )
    .unwrap();
    (mid, leaf)
}

pub(crate) fn make_stage_status_json<S: AsRef<str>>(
    stage_id: &str,
    expected: &[S],
    staged: &[S],
    missing: &[S],
) -> Value {
    let to_vals = |ids: &[S]| -> Vec<Value> {
        ids.iter()
            .map(|id| Value::String(id.as_ref().to_owned()))
            .collect()
    };
    json!({
        "stageId": stage_id,
        "expectedContainerIds": to_vals(expected),
        "stagedContainerIds": to_vals(staged),
        "missingContainerIds": to_vals(missing),
        "staleContainerIds": [],
        "expiresAt": "2026-12-28T20:15:00.000Z"
    })
}
