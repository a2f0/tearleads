//! People whom the server introduces, real or made up, and folders that they change.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, StoragePort};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint, get_trusted_user_identity_pin,
};
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::admin::tests::admin_roster_vouching_fixtures::ORIGIN;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::fixtures::served_folder::leaf_bundle;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_root_plan, signer_keys_for,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::keys::crypto::derive_user_encryption_key_pair;
use crate::sync::mutations::{
    ContainerMutationAuthor, ContainerRotationPlanInput, ContainerShareRecipient,
    GroupPrincipalPolicyRef, build_container_rekey_plan, unwrap_container_kek_path_for_mutation,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{Here, introduce};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::target_of;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::trust::served_organization_tests::{DOCUMENT, document_named};

pub(in crate::sync) const FOLDER: &str = "ctr-folder";

pub(in crate::sync) type Policies = StringMap<GroupPrincipalPolicyRef>;

/// Somebody with a device, which signs for them.
pub(in crate::sync) struct Person {
    pub(in crate::sync) who: DeviceChainFixture,
    pub(in crate::sync) actor: UserActor,
}

impl Person {
    fn of(who: DeviceChainFixture, organization: &str) -> Self {
        let device = &who.link1["addedDeviceKeys"][0];
        let text = |field: &str| device[field].as_str().unwrap();
        let author = ContainerMutationAuthor {
            organization_id: organization.to_owned(),
            signer_user_id: who.user_id.to_owned(),
            signer_device_id: device_signer_name(text("deviceId"), &who.hash1).unwrap(),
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

    pub(in crate::sync) const fn id(&self) -> &str {
        self.who.user_id
    }

    /// What the server says if it is asked who they are.
    pub(in crate::sync) fn introduce(&self, request: &HttpRequest) -> Option<HttpResponse> {
        introduce(&self.who, request)
    }
}

/// Dana, and somebody whom the server made up with her ID.
pub(in crate::sync) fn two_danas(organization: &str) -> [Person; 2] {
    let both = [
        build_device_chain_fixture(),
        build_device_chain_fixture_of(0x50),
    ];
    both.map(|who| Person::of(who, organization))
}

/// This device has seen other devices of `user_id` than the server shows. It knows who they
/// are.
pub(crate) fn has_seen_other_devices(storage: &mut impl StoragePort, user_id: &str) {
    let pin = get_trusted_user_identity_pin(storage, ORIGIN, user_id);
    let pin = pin.unwrap().unwrap();
    let seen = UserDeviceChainCheckpoint {
        identity_trust_domain: pin.identity_trust_domain,
        user_id: pin.user_id,
        root_signing_key_fingerprint: pin.signing_key_fingerprint,
        root_recovery_key_fingerprint: pin.encapsulation_key_fingerprint,
        version: 1,
        state_hash: "0".repeat(64),
        updated_at: SIGNED_AT.to_owned(),
    };
    let _ = advance_user_device_chain_checkpoint(storage, &seen).unwrap();
}

/// The folder `id` of `alice`, which she has shared with `person`.
pub(in crate::sync) fn shared_by(alice: &UserActor, id: &str, person: &UserActor) -> Value {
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
pub(in crate::sync) fn rekeyed_by(
    signer: &UserActor,
    folder: &Value,
    readers: [&UserActor; 2],
) -> Value {
    rekeyed_in(&StringMap::new(), signer, folder, &readers)
}

/// The same for a folder that is also shared with `groups`.
pub(in crate::sync) fn rekeyed_in(
    groups: &Policies,
    signer: &UserActor,
    folder: &Value,
    readers: &[&UserActor],
) -> Value {
    let keys = readers[0].caller_keys();
    let none = StringMap::new();
    let before = unwrap_container_kek_path_for_mutation(
        &PureRustBulkCrypto,
        crate::sync::mutations::ContainerProjectionWire::from_wire(folder),
        &keys,
        &none,
    )
    .unwrap();
    let targets = readers.iter();
    let targets = targets.map(|it| (it.target.user_id.clone(), it.target.clone()));
    let leaf = leaf_bundle(folder);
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
pub(in crate::sync) fn public_folder(id: &str, folder: &Value) -> Value {
    let key_epoch = &folder["containerKeks"][0]["containerKeyEpoch"];
    json!({ "containerId": id, "containerKeyEpoch": key_epoch, "path": folder["path"] })
}

impl Here {
    /// The document `id`, which `author` made in `ctr-open` and linked into `folder`.
    /// This device cannot open `folder`, so it gets only the states up to `present`,
    /// and the keys of `ctr-open`.
    pub(in crate::sync) fn document_beside(
        &self,
        id: &str,
        author: &UserActor,
        folder: &Value,
        present: &Value,
    ) -> Value {
        let same_user = author.author.signer_user_id == self.alice.author.signer_user_id;
        let open = if same_user {
            make_root_plan(&mut TestRng(7), ORG, "ctr-open", &self.alice).writer_projection
        } else {
            shared_by(&self.alice, "ctr-open", author)
        };
        let initial = document_named(id, author, &open);
        let mut maker = Self::new();
        let mut lane = lane_of(author);
        lane.register_user_target(self.alice.target.clone());
        lane.register_user_target(author.target.clone());
        for (signer_id, pk) in signer_keys_for(&[&self.alice, author]) {
            lane.register_trusted_signer_key(signer_id, pk).unwrap();
        }
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.url.ends_with("/documents/writer-projections/query") {
                encode_document_query_response(&initial)
            } else if request
                .url
                .ends_with("/containers/writer-projections/query")
            {
                encode_container_query_response(&[folder])
            } else {
                json_resp(200, &json!({ "attachments": [] }))
            }
        });
        let mut client = authed_mock_client(&mut http, &CLOCK);
        let mut rng = SplitMixRng(0x11CC);
        let mut held = HeldProjectionCitations::default();
        let folder_id = folder["containerId"].as_str().unwrap();
        let mut ports = crate::sync::MutationPorts::new(
            &mut lane,
            &mut maker.org.storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        );
        let _ = mutate_document_link_set(
            &mut ports,
            id,
            folder_id,
            DocumentLinkSetOp::Link,
            SIGNED_AT,
        )
        .unwrap();
        let mut document = lane
            .cached_document_projection(&mut maker.org.storage, id)
            .unwrap()
            .unwrap();
        document["authorizingContainerPaths"] = json!([open]);
        let hist = &present["containerKeks"][0]["containerManifestHistory"];
        document["documentContainerManifestHistory"]
            .as_array_mut()
            .unwrap()
            .extend(hist.as_array().unwrap().iter().cloned());
        document["linkedContainerPublicPaths"] = json!([public_folder(folder_id, present)]);
        document
    }

    /// Alice's folder, which she has shared with `person`.
    pub(in crate::sync) fn folder_shared_with(&self, person: &UserActor) -> Value {
        shared_by(&self.alice, FOLDER, person)
    }

    /// Reads `folder` from a server that answers everything else with `says`.
    pub(in crate::sync) fn read(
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
    pub(in crate::sync) fn read_document(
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
    pub(in crate::sync) fn has_verified(&mut self, folder: &Value) {
        let (signers, none) = (signer_keys_for(&[&self.alice]), StringMap::new());
        let (storage, author) = (&mut self.org.storage, &self.alice.author);
        accept_container_projection(
            storage,
            crate::sync::ServedProjectionRef::from_wire(folder),
            author,
            &signers,
            &none,
            SIGNED_AT,
        )
        .unwrap();
    }
}
