//! People whom the server introduces, real or made up, and folders that they change.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use crate::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_root_plan, signer_keys_for,
};
use crate::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::SyncError;
use super::crypto::derive_user_encryption_key_pair;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::mutations::{
    ContainerMutationAuthor, ContainerRotationPlanInput, ContainerShareRecipient,
    GroupPrincipalPolicyRef, build_container_rekey_plan, unwrap_container_kek_path_for_mutation,
};
use super::projections_wire::HeldProjectionCitations;
use super::recipient_checkpoints::RecipientCheckpoints;
use super::served_organization_tests::{DOCUMENT, document_named};
use super::step_projection_checkpoints::accept_container_projection;
use super::step_recipient_refresh_fixtures::CLOCK;
use super::step_recipient_refresh_identity_tests::{Here, identity, introduce};
use super::step_recipient_refresh_user_tests::target_of;

pub(super) const FOLDER: &str = "ctr-folder";

pub(super) type Policies = StringMap<GroupPrincipalPolicyRef>;

/// Somebody with a device, which signs for them.
pub(super) struct Person {
    pub(super) who: DeviceChainFixture,
    pub(super) actor: UserActor,
}

impl Person {
    fn of(who: DeviceChainFixture, organization: &str) -> Self {
        let device = &who.link1["addedDeviceKeys"][0];
        let text = |field: &str| device[field].as_str().unwrap();
        let author = ContainerMutationAuthor {
            organization_id: organization.to_owned(),
            signer_user_id: who.user_id.to_owned(),
            signer_device_id: text("deviceId").to_owned(),
            signer_public_key: decode_canonical_base64(text("signingPublicKey")).unwrap(),
            signer_secret_key: Zeroizing::new(who.dev_sign_priv.clone()),
        };
        let key = derive_user_encryption_key_pair(&who.ep1_secret).unwrap();
        let actor = UserActor {
            author,
            target: target_of(&who),
            kem_sk: key.secret_key,
        };
        Self { who, actor }
    }

    pub(super) const fn id(&self) -> &str {
        self.who.user_id
    }

    /// What the server says if it is asked who they are.
    pub(super) fn introduce(&self, request: &HttpRequest) -> Option<HttpResponse> {
        introduce(&self.who, request)
    }
}

/// Dana, and somebody whom the server made up with her ID.
pub(super) fn two_danas(organization: &str) -> [Person; 2] {
    let both = [
        build_device_chain_fixture(),
        build_device_chain_fixture_of(0x50),
    ];
    both.map(|who| Person::of(who, organization))
}

/// Says who `person` is, and that they have no devices.
pub(super) fn introduce_signer(person: &UserActor, request: &HttpRequest) -> Option<HttpResponse> {
    let id = &person.author.signer_user_id;
    if request.url.ends_with(&format!("/auth/user-identity/{id}")) {
        let (signing, recovery) = (&person.author.signer_public_key, &person.target.public_key);
        return Some(json_resp(200, &identity(id, signing, recovery)));
    }
    let devices = request.url.contains(&format!("/auth/device-states/{id}"));
    devices.then(|| json_resp(404, &json!({ "error": "User not found" })))
}

/// The folder `id` of `alice`, which she has shared with `person`.
pub(super) fn shared_by(alice: &UserActor, id: &str, person: &UserActor) -> Value {
    let organization = &alice.author.organization_id;
    let root = make_root_plan(&mut TestRng(5), organization, id, alice).writer_projection;
    let recipient = ContainerShareRecipient::User {
        target: &person.target,
        access_level: "admin",
    };
    share_container_to(&mut SplitMixRng(9), &root, alice, &recipient, SIGNED_AT).0
}

/// `folder`, which is shared with `signer`, after they gave it a new key. The planner wants
/// the key from before, which a made-up person does not have. A server seals anything in
/// its place: the signature covers only the hash of the sealed key.
/// `readers` are the people who can open the folder, and the first one opens it here.
pub(super) fn rekeyed_by(signer: &UserActor, folder: &Value, readers: [&UserActor; 2]) -> Value {
    rekeyed_in(&StringMap::new(), signer, folder, &readers)
}

/// The same for a folder that is also shared with `groups`.
pub(super) fn rekeyed_in(
    groups: &Policies,
    signer: &UserActor,
    folder: &Value,
    readers: &[&UserActor],
) -> Value {
    let keys = readers[0].caller_keys();
    let none = StringMap::new();
    let before =
        unwrap_container_kek_path_for_mutation(&PureRustBulkCrypto, folder, &keys, &none).unwrap();
    let targets = readers.iter();
    let targets = targets.map(|it| (it.target.user_id.clone(), it.target.clone()));
    let leaf = folder["path"].as_array().unwrap().last().unwrap();
    let epoch = leaf["state"]["epoch"].as_u64().unwrap();
    build_container_rekey_plan(
        &PureRustBulkCrypto,
        &mut SplitMixRng(0xDA00 + epoch),
        &ContainerRotationPlanInput {
            projection: folder,
            keyring_entries_override: None,
            author: &signer.author,
            caller_keys: &signer.caller_keys(),
            user_targets: &StringMap::from_pairs(targets),
            group_policies: groups,
            known_keks: &before,
            signed_at: SIGNED_AT,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap()
    .writer_projection
}

/// What the server sends of `folder` to somebody who cannot open it.
pub(super) fn public_folder(id: &str, folder: &Value) -> Value {
    let key_epoch = &folder["containerKeks"][0]["containerKeyEpoch"];
    json!({ "containerId": id, "containerKeyEpoch": key_epoch, "path": folder["path"] })
}

impl Here {
    /// The document `id`, which `author` made in `folder`. This device cannot open that
    /// folder, so it gets only the states up to `present`, and the keys of another one.
    pub(super) fn document_beside(
        &self,
        id: &str,
        author: &UserActor,
        folder: &Value,
        present: &Value,
    ) -> Value {
        let open = make_root_plan(&mut TestRng(7), ORG, "ctr-open", &self.alice).writer_projection;
        let mut document = document_named(id, author, folder);
        document["authorizingContainerPaths"] = json!([open]);
        document["documentContainerManifestHistory"] =
            present["containerKeks"][0]["containerManifestHistory"].clone();
        document["linkedContainerPublicPaths"] = json!([public_folder(FOLDER, present)]);
        document
    }

    /// Alice's folder, which she has shared with `person`.
    pub(super) fn folder_shared_with(&self, person: &UserActor) -> Value {
        shared_by(&self.alice, FOLDER, person)
    }

    /// Reads `folder` from a server that answers everything else with `says`.
    pub(super) fn read(
        &mut self,
        folder: &Value,
        says: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    ) -> Result<(), SyncError> {
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            says(request).unwrap_or_else(|| encode_container_query_response(&[folder]))
        });
        fetch_and_verify_container_projection(
            &mut self.lane,
            &mut self.org.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &mut HeldProjectionCitations::default(),
            FOLDER,
            SIGNED_AT,
        )
        .map(drop)
    }

    /// Reads `document` from a server that says that Dana is `person`.
    pub(super) fn read_document(
        &mut self,
        document: &Value,
        person: &Person,
    ) -> Result<(), SyncError> {
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            let answer = person.introduce(request);
            answer.unwrap_or_else(|| encode_document_query_response(document))
        });
        fetch_and_verify_document_projection(
            &mut self.lane,
            &mut self.org.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &mut HeldProjectionCitations::default(),
            DOCUMENT,
            SIGNED_AT,
        )
        .map(drop)
    }

    /// This device accepts `folder`, which Alice has signed.
    pub(super) fn has_verified(&mut self, folder: &Value) {
        let (signers, none) = (signer_keys_for(&[&self.alice]), StringMap::new());
        accept_container_projection(&mut self.org.storage, folder, &signers, &none, SIGNED_AT)
            .unwrap();
    }
}
