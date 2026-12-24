//! Keys go to the newest state of a user or a group that this device or the server
//! knows, not to the one that the page or the live executor still holds.

use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_engine::admin::policy_mutations::PrincipalHeadRef;
use tearleads_engine::admin::policy_snapshot::{group_policy_ref, load_cached_group_policy};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerShareRecipient, GroupPrincipalPolicyRef, UserEncryptionTarget,
    build_container_share_plan,
};

use super::names::cached_group;
use super::*;
use crate::commands_remote_org_remat_plan::speculative_share_projection;
pub(super) use crate::tests_remote_mutations_fixtures::served;
use crate::tests_remote_org_mutations::API;

#[path = "tests_remote_org_founders.rs"]
mod founders;
#[path = "tests_remote_org_group_owners.rs"]
mod owners;
#[path = "tests_remote_org_unread_people.rs"]
mod unread_people;

pub(super) const PHONE_ID: &str = "77777777-7777-4777-8777-777777777777";

/// The cached policy of a group or of the organization, as the server answers a
/// request for it.
fn served_policy(host: &NativeCallbackHost, id: &str) -> Value {
    let mut storage = HostStoragePort::new(host);
    let mut held = |kind| get_current_principal_policy_bundle(&mut storage, kind, id).unwrap();
    let held = held("organization").or_else(|| held("group")).unwrap();
    let kind = &held.principal_type;
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).unwrap();
    let mut served = json!({ "principalType": kind, "principalId": id });
    for (name, stored) in [
        ("currentState", &held.current_state_json),
        ("currentPayload", &held.current_payload_json),
        ("currentProjection", &held.current_projection_json),
        ("currentGrants", &held.current_grants_json),
        ("previousStates", &held.previous_states_json),
    ] {
        served[name] = parse(stored);
    }
    let mut envelopes = json!({ "principalType": kind, "principalId": id });
    envelopes["epoch"] = served["currentState"]["keyEpoch"].clone();
    envelopes["stateHash"] = served["currentState"]["stateHash"].clone();
    envelopes["envelopes"] = parse(&held.current_member_envelopes_json);
    served["currentMemberEnvelopes"] = envelopes;
    served
}

/// The root keys that this device knows a user by.
pub(super) fn pin_identity(host: &NativeCallbackHost, user_id: &str, keys: &TestKeys) {
    let pin = TrustedUserIdentityPin {
        identity_trust_domain: API.to_owned(),
        user_id: user_id.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(&keys.verify_key),
        signing_key_fingerprint: keys.signing_fp.clone(),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(&keys.encap_key),
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&keys.encap_key)),
        first_seen_at: NOW_ISO.to_owned(),
        provenance: IdentityPinProvenance::Link,
    };
    let _ = upsert_trusted_user_identity_pin(&mut HostStoragePort::new(host), &pin).unwrap();
}

/// A group that a container is shared with. Another device has added Bob to it.
struct Shared {
    groups: Groups,
    /// The group without Bob, as this device knows it.
    older: GroupPrincipalPolicyRef,
    /// The container, shared with the group while only Alice was in it.
    projection: Value,
    /// Has the organization and its groups as they are now.
    server: NativeCallbackHost,
    /// The group with Bob.
    newer: PrincipalHeadRef,
    /// The container, which got a new key together with the group.
    renewed: Value,
}

impl Shared {
    fn new() -> Self {
        let mut groups = Groups::live();
        pin_identity(&groups.host, USER_ID, &groups.fx.alice);
        let actor = live_actor(&groups.fx.alice, ORG_ID);
        let created = groups.create().body;
        // What the other device sends is what this one would send.
        let (id, _, _, added) = first_http(&groups.ask("addUserToGroup", &add_bob()));
        let refused = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let _ = deliver_json(&groups.host, &mut groups.state, id, 403, &refused);

        let (server, _) = setup_sync(true);
        let fx = &groups.fx;
        for policy in [
            &fx.admins,
            &fx.members.request_json,
            &fx.directory,
            &created["organizationPolicy"],
            &created["initialGroupPolicy"],
            &added["organizationPolicy"],
            &added["groupPolicy"],
            &added["memberPolicy"],
        ] {
            cache_policy(&server, policy);
        }
        let older = compute_authored_policy_head(&created["initialGroupPolicy"]);
        let older = older.unwrap().state_hash;
        let mut storage = HostStoragePort::new(&groups.host);
        let older = load_cached_group_policy(&mut storage, GROUP_ID, &older).unwrap();
        let older = group_policy_ref(&older);
        let projection = groups.shared_with(&older, &actor);
        let with_bob = cached_group(&server, GROUP_ID);
        Self {
            renewed: groups.rekeyed(&projection, with_bob, &actor),
            groups,
            older,
            projection,
            server,
            newer: compute_authored_policy_head(&added["groupPolicy"]).unwrap(),
        }
    }

    /// The container, shared with Bob himself as well.
    fn shared_with_bob(&self) -> Value {
        let alice = live_actor(&self.groups.fx.alice, ORG_ID);
        let bob = UserEncryptionTarget {
            user_id: BOB_ID.to_owned(),
            ..live_actor(&self.groups.fx.bob, ORG_ID).target
        };
        let recipient = ContainerShareRecipient::User {
            target: &bob,
            access_level: "read",
        };
        let group = StringMap::from([(GROUP_ID.to_owned(), self.older.clone())]);
        self.groups
            .share(&self.projection, &recipient, &group, &alice)
    }

    /// Answers the request for the container that `step` makes.
    fn serve(&mut self, container: &Value, step: &Value) -> Value {
        let (id, _, url, _) = first_http(step);
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        let Groups { host, state, .. } = &mut self.groups;
        deliver_json(host, state, id, 200, container)
    }

    /// Refuses the request `id`, as it cites the group without Bob, and answers
    /// the engine's reads of policies. Returns what the engine does next.
    fn refuse(&mut self, id: u64) -> Value {
        let refusal = json!({
            "error": "principal policy is stale",
            "code": "principal_policy_stale",
            "principalHeads": [self.newer.to_json()],
        });
        let mut next = deliver_json(&self.groups.host, &mut self.groups.state, id, 409, &refusal);
        // The group, the organization that says who may sign for it, and Admins.
        for asked in [GROUP_ID, ORG_ID, ADMIN_GRP] {
            let (id, method, url, _) = first_http(&next);
            assert!(url.ends_with(&format!("/{asked}/policy")), "{url}");
            assert_eq!(method, "GET");
            let answer = served_policy(&self.server, asked);
            next = deliver_json(&self.groups.host, &mut self.groups.state, id, 200, &answer);
        }
        next
    }
}

impl Groups {
    /// The organization, with the live executor that a signed-in app has.
    fn live() -> Self {
        let mut groups = Self::new();
        groups.install_credentials();
        groups
    }

    /// Starts the live executor, which has read nothing yet.
    pub(super) fn sign_in(&mut self) {
        self.install_credentials();
    }

    pub(super) fn install_credentials(&mut self) {
        let mut params = live_actor(&self.fx.alice, ORG_ID).credentials_json("seed");
        params["author"]["signerDeviceId"] = json!("dev-1");
        let method = "syncInstallCredentials";
        let _ = call_ok(&self.host, &mut self.state, method, &params);
    }

    /// The container that `projection` describes, shared with `recipient` too.
    pub(super) fn share(
        &self,
        projection: &Value,
        recipient: &ContainerShareRecipient<'_>,
        groups: &StringMap<GroupPrincipalPolicyRef>,
        actor: &LiveActor,
    ) -> Value {
        let plan = build_container_share_plan(
            &PureRustBulkCrypto,
            &mut HostRng::new(&self.host),
            projection,
            recipient,
            &actor.author,
            &CallerUnwrapKeys {
                user_secret_keys_by_fingerprint: StringMap::from([(
                    actor.target.key_fingerprint.clone(),
                    actor.kem_sk.clone(),
                )]),
                group_secret_keys_by_epoch_id: StringMap::new(),
            },
            groups,
            &RecipientCheckpoints::load(&mut HostStoragePort::new(&self.host)).unwrap(),
            &StringMap::new(),
            NOW_ISO,
        )
        .unwrap();
        speculative_share_projection(projection, &plan.head).unwrap()
    }

    /// Asks for a change of the container that `projection` describes. The engine reads it
    /// itself before a revoke.
    pub(super) fn ask_container(
        &mut self,
        operation: &str,
        projection: &Value,
        change: &Value,
    ) -> Value {
        let alice = &self.fx.alice;
        let actor = live_actor(alice, ORG_ID);
        let mut params = actor.credentials_json("seed");
        params["operation"] = json!(operation);
        params["containerId"] = json!(CONTAINER_ID);
        params["projection"] = projection.clone();
        params["userTargets"] = json!([
            target_json(USER_ID, alice),
            target_json(BOB_ID, &self.fx.bob)
        ]);
        params["signerPublicKeys"] = json!([{
            "userId": USER_ID,
            "deviceId": actor.author.signer_device_id,
            "keyFingerprint": alice.signing_fp,
            "publicKeyBase64": encode_canonical_base64(&alice.verify_key),
        }]);
        for (field, value) in change.as_object().unwrap() {
            params[field] = value.clone();
        }
        let method = "remoteContainerMutation";
        let asked = call_ok(&self.host, &mut self.state, method, &params);
        if operation != "revoke" {
            return asked;
        }
        let read = first_http(&asked).0;
        deliver_json(&self.host, &mut self.state, read, 200, &served(projection))
    }

    /// This device has followed a user's devices to the state `state_hash`.
    fn follow_devices(&self, user_id: &str, keys: &TestKeys, state_hash: &str) {
        self.follow_devices_to(2, user_id, keys, state_hash);
    }

    fn follow_devices_to(&self, version: i64, user_id: &str, keys: &TestKeys, state_hash: &str) {
        pin_identity(&self.host, user_id, keys);
        let checkpoint = UserDeviceChainCheckpoint {
            identity_trust_domain: API.to_owned(),
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: keys.signing_fp.clone(),
            root_recovery_key_fingerprint: hex_lower(&sha256_bytes(&keys.encap_key)),
            version,
            state_hash: state_hash.to_owned(),
            updated_at: NOW_ISO.to_owned(),
        };
        let _ = advance_user_device_chain_checkpoint(
            &mut HostStoragePort::new(&self.host),
            &checkpoint,
        )
        .unwrap();
    }

    /// This device has followed Bob's devices further than the page.
    fn follow_bobs_devices(&self) {
        self.follow_devices(BOB_ID, &self.fx.bob, &"b".repeat(64));
    }

    /// Enrols this install as Alice's phone. Returns the author that the page then
    /// names, without a key, and the name that the phone signs with.
    fn enrol_phone(&self) -> (Value, String) {
        let alice = &self.fx.alice;
        self.follow_devices(USER_ID, alice, &alice.device_hash);
        let phone = gen_keys(0x91);
        let row = UserDeviceEnrollment {
            identity_trust_domain: API.to_owned(),
            user_id: USER_ID.to_owned(),
            status: DeviceEnrollmentStatus::Enrolled,
            device_id: PHONE_ID.to_owned(),
            signing_public_key: encode_canonical_base64(&phone.verify_key),
            signing_private_key: encode_canonical_base64(&phone.sign_key),
            encapsulation_public_key: encode_canonical_base64(&phone.encap_key),
            encapsulation_secret_key: encode_canonical_base64(&phone.decap_key),
            key_epoch_secrets: json!([encode_canonical_base64(&alice.epoch_secret)]).to_string(),
            chain_version: 2,
            chain_state_hash: alice.device_hash.clone(),
            updated_at: NOW_ISO.to_owned(),
        };
        let mut storage = HostStoragePort::new(&self.host);
        let _ = save_user_device_enrollment(&mut storage, &row, false).unwrap();
        let author = json!({
            "organizationId": ORG_ID,
            "signerUserId": USER_ID,
            "signerDeviceId": PHONE_ID,
            "useEnrolledDeviceSigner": true,
        });
        let name = device_signer_name(PHONE_ID, &alice.device_hash).unwrap();
        (author, name)
    }
}

/// The server's answer to a request for a policy that this device has cached.
pub(super) fn policy_of(host: &NativeCallbackHost, id: &str) -> Value {
    served_policy(host, id)
}

/// The version of the group that a container request cites.
pub(super) fn cited(request: &Value) -> &Value {
    &request["principalPolicyRefs"][0]["version"]
}

#[test]
fn a_share_refused_over_a_group_is_sent_again_with_its_newer_state() {
    let with_bob =
        json!({ "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": "read" } });
    let of_bob = json!({ "subjectId": BOB_ID });
    for (operation, change, enrolled) in [
        ("share", &with_bob, false),
        ("share", &with_bob, true),
        ("revoke", &of_bob, false),
        ("revoke", &of_bob, true),
    ] {
        let mut shared = Shared::new();
        let mut change = change.clone();
        if enrolled {
            (change["author"], _) = shared.groups.enrol_phone();
        }
        let projection = match operation {
            "revoke" => shared.shared_with_bob(),
            _ => shared.projection.clone(),
        };
        let asked = shared.groups.ask_container(operation, &projection, &change);
        let (id, _, url, first) = first_http(&asked);
        assert!(url.ends_with(&format!("/{operation}")), "{url}");
        assert_eq!(cited(&first), 1);

        let mut next = shared.refuse(id);
        // Nobody else is let in, nor another grant revoked, under the key from before
        // the group's change.
        let (id, _, read, _) = first_http(&next);
        assert!(read.ends_with("/writer-projections/query"), "{read}");
        let renewed = match operation {
            "revoke" => {
                let actor = live_actor(&shared.groups.fx.alice, ORG_ID);
                let with_bob = cached_group(&shared.server, GROUP_ID);
                served(&shared.groups.rekeyed(&projection, with_bob, &actor))
            }
            _ => served(&shared.renewed),
        };
        let groups = &mut shared.groups;
        next = deliver_json(&groups.host, &mut groups.state, id, 200, &renewed);
        let (_, _, again, second) = first_http(&next);
        assert_eq!((again, cited(&second)), (url, &json!(2)));
    }
}

type Ask = fn(&mut Groups) -> Value;

/// The ways to wrap a key for Bob, whose devices the page names in all of them.
const FOR_BOB: [(&str, Ask); 4] = [
    ("share", |groups| share_with_bob(groups, json!({}))),
    ("share from a phone", |groups| {
        let (author, _) = groups.enrol_phone();
        share_with_bob(groups, json!({ "author": author }))
    }),
    ("enrol", |groups| groups.ask("addUserToGroup", &add_bob())),
    ("enrol from a phone", |groups| {
        let mut change = add_bob();
        (change["author"], _) = groups.enrol_phone();
        groups.ask("addUserToGroup", &change)
    }),
];

fn share_with_bob(groups: &mut Groups, mut change: Value) -> Value {
    let projection = create(&[&groups.container])["metadataProjection"].clone();
    change["recipient"] = json!({ "kind": "user", "userId": BOB_ID, "accessLevel": "read" });
    groups.ask_container("share", &projection, &change)
}

/// The live executor has read them too.
#[test]
fn a_key_goes_to_the_devices_that_the_executor_has_of_a_user() {
    for (name, ask) in FOR_BOB {
        let mut groups = Groups::live();
        let _ = groups.create();
        groups.follow_bobs_devices();
        let now = LiveActor::new(0x21, ORG_ID, BOB_ID, "dev-b").target;
        let executor = groups.state.sync.as_mut().unwrap().executor.as_mut();
        executor
            .unwrap()
            .register_user_target(UserEncryptionTarget {
                user_device_state_hash: "b".repeat(64),
                ..now.clone()
            });
        let (_, method, _, body) = first_http(&ask(&mut groups));
        assert_ne!(method, "GET", "{name}");
        let body = body.to_string();
        let older = hex_lower(&sha256_bytes(&groups.fx.bob.encap_key));
        assert!(body.contains(&now.key_fingerprint), "{name}");
        assert!(!body.contains(&older), "{name}");
    }
}

/// Alice is an admin already, so adding Bob wraps no key for her unless hers changed.
#[test]
fn a_key_is_replaced_once_a_member_who_holds_it_has_removed_a_device() {
    let mut groups = Groups::live();
    let _ = groups.create();
    groups.follow_devices(USER_ID, &groups.fx.alice, &"a".repeat(64));
    let (id, method, url, _) = first_http(&groups.ask("addUserToGroup", &add_bob()));
    let devices = format!("/auth/device-states/{USER_ID}");
    assert!(method == "GET" && url.contains(&devices), "{method} {url}");
    let down = json!({ "error": "unavailable" });
    let done = deliver_json(&groups.host, &mut groups.state, id, 503, &down);
    assert_eq!(done["lastWorkflowResult"]["ok"], false, "{done}");

    let now = LiveActor::new(0x22, ORG_ID, USER_ID, "dev-2").target;
    let executor = groups.state.sync.as_mut().unwrap().executor.as_mut();
    executor
        .unwrap()
        .register_user_target(UserEncryptionTarget {
            user_device_state_hash: "a".repeat(64),
            ..now.clone()
        });
    let (_, method, _, commit) = first_http(&groups.ask("addUserToGroup", &add_bob()));
    let directory = &commit["organizationPolicy"];
    assert_eq!(
        (method.as_str(), &directory["state"]["keyEpoch"]),
        ("PUT", &json!(2))
    );
    let envelopes = directory["memberEnvelopes"].as_array().unwrap();
    assert_eq!(envelopes[0]["memberKeyFingerprint"], now.key_fingerprint);
}

#[test]
fn no_key_goes_to_the_devices_that_the_page_still_has_of_a_user() {
    for (name, ask) in FOR_BOB {
        let mut groups = Groups::live();
        let _ = groups.create();
        groups.follow_bobs_devices();
        let (id, method, url, _) = first_http(&ask(&mut groups));
        assert_eq!(method, "GET", "{name}");
        assert!(
            url.contains(&format!("/auth/device-states/{BOB_ID}")),
            "{name}: {url}"
        );

        let down = json!({ "error": "unavailable" });
        let done = deliver_json(&groups.host, &mut groups.state, id, 503, &down);
        assert_eq!(done["effects"], json!([]), "{name}: {done}");
        assert_eq!(done["lastWorkflowResult"]["ok"], false, "{name}: {done}");
    }
}
