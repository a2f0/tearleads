//! An organization with an administrator and a plain member, for the tests of
//! its independent root folders. Only two of its groups may hold grants on one:
//! the administrators manage it and the members read it.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::policy_mutations::PrincipalHeadRef;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    ContainerMutationAuthor, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state,
};

use crate::AppWorld;
use crate::app_authz_parity_tests::sign_test_event;
use crate::app_mutation_tests::{BOB_LAPTOP, enrolled_mutation_author, probe_http, send_post_json};
use crate::app_scenario_fixture::LAPTOP;
use crate::error::SimError;
use crate::server_http::SimHttpPort;

/// Alice administers the organization, and Bob is a member of it.
pub(crate) struct MetadataRootFixture {
    pub(crate) world: AppWorld,
    pub(crate) http: SimHttpPort,
    pub(crate) org_id: String,
    /// Signs as Alice.
    pub(crate) author: ContainerMutationAuthor,
    pub(crate) alice_uid: String,
    pub(crate) alice_tok: String,
    pub(crate) bob_uid: String,
    pub(crate) bob_tok: String,
    reserved_grants: Value,
    principal_heads: Value,
}

impl MetadataRootFixture {
    pub(crate) fn new(seed: u64) -> Result<Self, SimError> {
        let mut world = AppWorld::new(seed, &[LAPTOP])?;
        let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
        world.start_all()?;
        world.settle()?;
        let org_id = world.device(LAPTOP)?.user.organization_id.clone();
        let alice_uid = world.device(LAPTOP)?.user.user_id.clone();
        let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
        let bob_tok = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
        let author = enrolled_mutation_author(&mut world, LAPTOP, &org_id)?;
        let (admins, members) = {
            let srv = world.server()?;
            let rm = &srv.org_read_models[&org_id];
            (
                rm.current_admins().unwrap().head.clone(),
                rm.current_members().unwrap().head.clone(),
            )
        };
        let http = probe_http(&world, 600);
        Ok(Self {
            world,
            http,
            org_id,
            author,
            alice_uid,
            alice_tok,
            bob_uid,
            bob_tok,
            reserved_grants: json!([
                { "subjectType": "group", "subjectId": admins.principal_id, "accessLevel": "admin" },
                { "subjectType": "group", "subjectId": members.principal_id, "accessLevel": "read" },
            ]),
            principal_heads: json!([head_json(&admins), head_json(&members)]),
        })
    }

    /// Alice creates the root `ids.0`, with the metadata document `ids.1`, with
    /// the grants it must have.
    pub(crate) fn create_root(&mut self, ids: (&str, &str), slot: &str) -> (u16, Value) {
        let request = signed_root_create_body(
            &mut self.world,
            &self.author,
            ids,
            slot,
            (&self.reserved_grants, &self.principal_heads),
        );
        self.send_create(&self.alice_tok.clone(), &request)
    }

    /// The root with any other grants is refused with `error`: without a grant,
    /// with members who write, and with administrators who only read.
    pub(crate) fn assert_other_grants_refused(
        &mut self,
        ids: (&str, &str),
        slot: &str,
        error: &str,
    ) {
        let mut members_write = self.reserved_grants.clone();
        members_write[1]["accessLevel"] = json!("write");
        let mut admins_read = self.reserved_grants.clone();
        admins_read[0]["accessLevel"] = json!("read");
        let heads = self.principal_heads.clone();
        for (grants, heads) in [
            (json!([]), json!([])),
            (members_write, heads.clone()),
            (admins_read, heads),
        ] {
            let request = signed_root_create_body(
                &mut self.world,
                &self.author,
                ids,
                slot,
                (&grants, &heads),
            );
            let (status, answer) = self.send_create(&self.alice_tok.clone(), &request);
            assert_eq!(status, 403, "{grants}: {answer}");
            assert_eq!(answer["error"], error, "{grants}");
        }
    }

    /// Bob creates the root with the grants it must have.
    pub(crate) fn create_root_as_bob(
        &mut self,
        ids: (&str, &str),
        slot: &str,
    ) -> Result<(u16, Value), SimError> {
        let bob = enrolled_mutation_author(&mut self.world, BOB_LAPTOP, &self.org_id)?;
        let request = signed_root_create_body(
            &mut self.world,
            &bob,
            ids,
            slot,
            (&self.reserved_grants, &self.principal_heads),
        );
        Ok(self.send_create(&self.bob_tok.clone(), &request))
    }

    fn send_create(&mut self, token: &str, request: &Value) -> (u16, Value) {
        send_post_json(
            &mut self.http,
            "/containers/with-metadata-document",
            token,
            request,
        )
    }

    /// Alice grants Bob write access to the root `cid`, which already gives every
    /// member read access.
    pub(crate) fn share_with_bob(
        &mut self,
        cid: &str,
        event_id: &str,
    ) -> Result<(u16, Value), SimError> {
        let (manifest_hash, bob_head) = {
            let srv = self.world.server()?;
            let bob = srv.org_read_models[&self.org_id]
                .directory_users
                .iter()
                .find(|u| u.user_id == self.bob_uid)
                .expect("bob in org directory");
            (
                srv.containers[cid].manifest_hash.clone(),
                json!({
                    "userId": self.bob_uid,
                    "userDeviceStateHash": bob.user_device_state_hash,
                    "userKeyEpoch": bob.user_key_epoch,
                    "keyFingerprint": hex_lower(&sha256_bytes(&bob.encryption_public_key)),
                }),
            )
        };
        let body = json!({
            "eventType": "container.grant",
            "grant": { "subjectType": "user", "subjectId": self.bob_uid, "accessLevel": "write" },
            "referencedUserDeviceHead": bob_head,
        });
        let (event, _) = sign_test_event(
            &mut self.world.rng,
            &self.author,
            (
                "container",
                cid,
                "container.grant",
                Some(&manifest_hash),
                &[],
                event_id,
            ),
            &body,
        );
        Ok(send_post_json(
            &mut self.http,
            &format!("/containers/{cid}/share"),
            &self.alice_tok,
            &json!({ "body": body, "event": event }),
        ))
    }

    /// Alice manages the root `cid` and Bob reads it.
    pub(crate) fn assert_reserved_access(&self, cid: &str) -> Result<(), SimError> {
        let srv = self.world.server()?;
        assert_eq!(
            srv.effective_container_access(cid, &self.alice_uid),
            Some("admin")
        );
        assert_eq!(
            srv.effective_container_access(cid, &self.bob_uid),
            Some("read")
        );
        Ok(())
    }
}

fn head_json(head: &PrincipalHeadRef) -> Value {
    json!({
        "principalType": "group", "principalId": head.principal_id,
        "version": head.version, "keyEpoch": head.key_epoch,
        "stateHash": head.state_hash, "keyFingerprint": head.key_fingerprint,
    })
}

/// The signed request for a root folder in the system slot `slot`.
fn signed_root_create_body(
    world: &mut AppWorld,
    author: &ContainerMutationAuthor,
    (cid, meta_doc_id): (&str, &str),
    slot: &str,
    (direct_grants, principal_heads): (&Value, &Value),
) -> Value {
    let org_id = &author.organization_id;
    let kek_pk = encode_canonical_base64(
        &derive_user_encryption_key_pair(&[7_u8; 32])
            .unwrap()
            .public_key,
    );
    let kek_epoch_id = "00000000-0000-4000-8000-000000000106";
    let ctr_body = json!({
        "containerKeyEpochId": kek_epoch_id,
        "containerKeyPublicKey": kek_pk,
        "directGrants": direct_grants,
        "eventType": "container.create",
        "metadataDocumentId": meta_doc_id,
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "referencedPrincipalHeads": principal_heads,
        "referencedUserDeviceHeads": [],
        "systemSlot": slot,
    });
    let (ctr_event, ctr_event_hash) = sign_test_event(
        &mut world.rng,
        author,
        (
            "container",
            cid,
            "container.create",
            None,
            &[],
            "00000000-0000-4000-8000-000000000104",
        ),
        &ctr_body,
    );
    let derived_ctr = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": cid, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": ctr_event_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": meta_doc_id, "systemSlot": slot,
        "containerKeyEpochId": kek_epoch_id, "containerKeyPublicKey": kek_pk,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": principal_heads, "referencedUserDeviceHeads": [],
    }))
    .unwrap();
    let meta_body = json!({
        "blobRewraps": [],
        "containerId": cid,
        "containerManifestHash": derived_ctr.manifest_hash,
        "eventType": "document.link",
    });
    let (meta_event, meta_event_hash) = sign_test_event(
        &mut world.rng,
        author,
        (
            "document",
            meta_doc_id,
            "document.link",
            None,
            std::slice::from_ref(&derived_ctr.manifest_hash),
            "00000000-0000-4000-8000-000000000105",
        ),
        &meta_body,
    );
    let derived_meta = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": meta_doc_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": meta_event_hash,
        "linkedContainerIds": [cid],
    }))
    .unwrap();
    json!({
        "container": {
            "body": ctr_body, "event": ctr_event,
            "expectedManifestHash": derived_ctr.manifest_hash,
            "keyEpoch": {
                "id": kek_epoch_id, "containerId": cid, "keyEpoch": 1,
                "accessManifestHash": derived_ctr.manifest_hash,
                "parentContainerKeyEpochId": Value::Null,
                "createdByEventHash": ctr_event_hash,
                "createdByManifestHash": derived_ctr.manifest_hash,
            },
            "wraps": [],
        },
        "metadataDocument": {
            "body": meta_body, "event": meta_event,
            "expectedManifestHash": derived_meta.manifest_hash,
            "contentKeyBundle": { "contentKeyEpoch": 1, "targetHash": "a".repeat(64), "targets": [] },
        },
    })
}
