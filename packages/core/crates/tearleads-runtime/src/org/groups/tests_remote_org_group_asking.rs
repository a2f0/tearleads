//! How a test asks for a change of a group: with a session that has the keys, and with a
//! server that shows what the engine reads before it plans the change.

use tearleads_client::repos::identity_pins::IdentityPinProvenance;

use super::deleted_folders::store_folder;
use super::names::NAMES_FOLDER;
use super::recipients::{policy_of, served};
use super::*;

/// The name by which the user chooses the group.
fn name_of(group_id: &str) -> &'static str {
    match group_id {
        ADMIN_GRP => "Admins",
        MEMBER_GRP => "Members",
        _ => "Family Care",
    }
}

/// Has `host` know the organization, of which it has met the founder in `trust_domain`.
/// Returns the organization's policy as the server has it.
pub(crate) fn known_organization(host: &NativeCallbackHost, trust_domain: &str) -> Value {
    let fx = build_fixture(host);
    let by_link = IdentityPinProvenance::Link;
    fx.alice.pin_in(trust_domain, host, USER_ID, by_link);
    cache_policy(host, &fx.directory);
    policy_of(host, ORG_ID)
}

impl Groups {
    /// Starts a session that has the keys of Alice and Bob.
    pub(super) fn know_everybody(&mut self) {
        let Self { fx, .. } = self;
        let people = json!([
            target_json(USER_ID, &fx.alice),
            target_json(BOB_ID, &fx.bob)
        ]);
        self.install_keys(&people, &json!([]));
    }

    /// Starts a session that has the keys `people`, and those of `signers`.
    pub(super) fn install_keys(&mut self, people: &Value, signers: &Value) {
        use tearleads_core::keying::base64::decode_canonical_base64;
        use tearleads_proto::engine::v1::{SyncTrustedSignerPublicKey, SyncUserEncryptionTarget};

        let mut req = live_actor(&self.fx.alice, ORG_ID).credentials_proto("seed");
        req.author.as_mut().unwrap().signer_device_id = Some("dev-1".to_owned());
        req.user_targets = people
            .as_array()
            .unwrap()
            .iter()
            .map(|p| SyncUserEncryptionTarget {
                user_id: p["userId"].as_str().unwrap().to_owned(),
                user_device_state_hash: p["userDeviceStateHash"].as_str().unwrap().to_owned(),
                user_key_epoch: u32::try_from(p["userKeyEpoch"].as_u64().unwrap()).unwrap(),
                public_key: decode_canonical_base64(p["publicKeyBase64"].as_str().unwrap())
                    .unwrap(),
                key_fingerprint: p["keyFingerprint"].as_str().unwrap().to_owned(),
            })
            .collect();
        req.signer_public_keys = signers
            .as_array()
            .unwrap()
            .iter()
            .map(|s| SyncTrustedSignerPublicKey {
                user_id: s["userId"].as_str().unwrap().to_owned(),
                device_id: s["deviceId"].as_str().unwrap().to_owned(),
                key_fingerprint: s["keyFingerprint"].as_str().unwrap().to_owned(),
                public_key: decode_canonical_base64(s["publicKeyBase64"].as_str().unwrap())
                    .unwrap(),
            })
            .collect();
        let _ = crate::test_host::sync_install_credentials_proto(&self.host, &mut self.state, &req);
    }

    /// Asks for a change, and answers what the engine reads to plan it. The server has the
    /// policies that this device has. `change` may bring the folder of the group names.
    pub(super) fn ask(&mut self, operation: &str, change: &Value) -> Value {
        let mut change = change.clone();
        let brought = change.as_object_mut().unwrap().remove(NAMES_FOLDER);
        let names = match brought {
            Some(folder) => self.know_names_folder(&folder),
            None => projection_batch(ORG_ID, &[&self.folder]),
        };
        let asked = self.ask_plainly(operation, &change);
        self.answer_first_reads(None, &names, asked)
    }

    pub(super) fn ask_plainly(&mut self, operation: &str, change: &Value) -> Value {
        let params = self.request(operation, change);
        call_ok(&self.host, &mut self.state, "remoteOrgWorkflow", &params)
    }

    /// This device knows `folder` as the one that keeps the names of the groups. Returns how
    /// the server shows it.
    pub(super) fn know_names_folder(&self, folder: &Value) -> Value {
        let id = folder["containerId"].as_str().unwrap();
        store_folder(&self.host, id, None, Some(&metadata_slot(ORG_ID)));
        served(folder)
    }

    /// Answers the reads that `step` starts with: of policies as `server` has them, or this
    /// device, and of the folder `names`.
    pub(super) fn answer_first_reads(
        &mut self,
        server: Option<&NativeCallbackHost>,
        names: &Value,
        mut step: Value,
    ) -> Value {
        let folder = json!([names["results"][0]["containerId"]]);
        while step["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, body) = first_http(&step);
            let path = url.split('?').next().unwrap();
            let answer = if let Some(of) = path.strip_suffix("/policy") {
                policy_of(server.unwrap_or(&self.host), of.rsplit('/').next().unwrap())
            } else if body["containerIds"] == folder {
                names.clone()
            } else {
                break;
            };
            step = deliver_json(&self.host, &mut self.state, id, 200, &answer);
        }
        step
    }

    pub(super) fn request(&self, operation: &str, change: &Value) -> Value {
        let alice = &self.fx.alice;
        let mut params = json!({
            "operation": operation,
            "identityTrustDomain": API,
            "organizationId": ORG_ID,
            "userId": USER_ID,
            "signingFingerprint": alice.signing_fp,
            "groupId": GROUP_ID,
            "author": {
                "organizationId": ORG_ID,
                "signerUserId": USER_ID,
                "signerDeviceId": format!("signing-key:{}", alice.signing_fp),
                "signerPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
                "signerSecretKeyBase64": encode_canonical_base64(&alice.sign_key),
            },
        });
        // The scope names its user apart from the user that changes.
        params["scope"] = params.clone();
        for (field, value) in change.as_object().unwrap() {
            params[field] = value.clone();
        }
        if change.get("chosenGroupName").is_none() {
            let group_id = params["groupId"].as_str().unwrap();
            params["chosenGroupName"] = json!(name_of(group_id));
        }
        params
    }
}
