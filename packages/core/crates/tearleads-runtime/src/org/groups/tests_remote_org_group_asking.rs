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
        let req = self.request_proto(operation, change);
        let status = crate::test_host::remote_org_proto(&self.host, &mut self.state, &req);
        crate::test_host::proto_status_to_test_json(&status)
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

    pub(super) fn request_proto(
        &self,
        operation: &str,
        change: &Value,
    ) -> tearleads_proto::engine::v1::RemoteOrgWorkflowRequest {
        use tearleads_core::keying::base64::decode_canonical_base64;
        use tearleads_proto::engine::v1::{RemoteGroupCommit, RemoteOrgWorkflowOperation as Op};

        let alice = &self.fx.alice;
        let scope = group_scope_from_json(change, &alice.signing_fp);
        let read_model_cursor = change
            .get("readModelCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if operation == "policyJournalRecover" {
            let mut req = crate::test_host::org_op_req(Op::PolicyJournalRecover);
            req.scope = Some(scope);
            req.signing_public_key = Some(
                decode_canonical_base64(change["signingPublicKeyBase64"].as_str().unwrap())
                    .unwrap(),
            );
            req.read_model_cursor = read_model_cursor;
            return req;
        }
        let author = group_author_from_json(change, alice);
        let group_id = change
            .get("groupId")
            .and_then(Value::as_str)
            .unwrap_or(GROUP_ID);
        let chosen_group_name = match change.get("chosenGroupName") {
            None => Some(name_of(group_id).to_owned()),
            Some(Value::Null) => None,
            Some(v) => v.as_str().map(str::to_owned),
        };
        let mut commit = RemoteGroupCommit::default();
        commit.scope = Some(scope);
        group_id.clone_into(&mut commit.group_id);
        commit.read_model_cursor = read_model_cursor;
        commit.author = Some(author);
        commit.chosen_group_name = chosen_group_name;
        let op = match operation {
            "createGroup" => {
                commit.name = change
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Op::CreateGroup
            }
            "deleteGroup" => Op::DeleteGroup,
            "addUserToGroup" => {
                commit.user_id = change
                    .get("userId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Op::AddUserToGroup
            }
            "removeUserFromGroup" => {
                commit.user_id = change
                    .get("userId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Op::RemoveUserFromGroup
            }
            "setGrant" => {
                commit.container_id = change
                    .get("containerId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                commit.access_level = change
                    .get("accessLevel")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Op::SetGrant
            }
            "revokeGrant" => {
                commit.container_id = change
                    .get("containerId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Op::RevokeGrant
            }
            other => panic!("unexpected group workflow operation: {other}"),
        };
        let mut req = crate::test_host::org_op_req(op);
        req.group_commit = Some(commit);
        req
    }
}

fn group_scope_from_json(
    change: &Value,
    default_signing_fp: &str,
) -> tearleads_proto::engine::v1::PolicyJournalScope {
    use tearleads_proto::engine::v1::{PolicyJournalDeviceSignerScope, PolicyJournalScope};

    let scope_src = change
        .get("scope")
        .filter(|v| v.is_object())
        .unwrap_or(change);
    let scope_str = |k: &str, default: &str| {
        scope_src
            .get(k)
            .and_then(Value::as_str)
            .unwrap_or(default)
            .to_owned()
    };
    let device_signer = scope_src
        .get("deviceSigner")
        .filter(|v| v.is_object())
        .map(|ds| PolicyJournalDeviceSignerScope {
            device_id: ds["deviceId"].as_str().unwrap().to_owned(),
            fingerprint: ds["fingerprint"].as_str().unwrap().to_owned(),
        });
    // `scope.userId` defaults to `USER_ID` (never the target member `change["userId"]`).
    let scope_user_id = change
        .get("scope")
        .and_then(|s| s.get("userId"))
        .and_then(Value::as_str)
        .unwrap_or(USER_ID)
        .to_owned();
    PolicyJournalScope {
        identity_trust_domain: scope_str("identityTrustDomain", API),
        organization_id: scope_str("organizationId", ORG_ID),
        user_id: scope_user_id,
        signing_fingerprint: scope_str("signingFingerprint", default_signing_fp),
        device_signer,
    }
}

fn group_author_from_json(
    change: &Value,
    alice: &TestKeys,
) -> tearleads_proto::engine::v1::SyncAuthorCredentials {
    use tearleads_core::keying::base64::decode_canonical_base64;
    use tearleads_proto::engine::v1::SyncAuthorCredentials;

    let mut a = SyncAuthorCredentials::default();
    if let Some(obj) = change.get("author").filter(|v| v.is_object()) {
        a.organization_id = obj["organizationId"].as_str().unwrap_or(ORG_ID).to_owned();
        a.signer_user_id = obj["signerUserId"].as_str().unwrap_or(USER_ID).to_owned();
        a.signer_device_id = obj
            .get("signerDeviceId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if obj
            .get("useEnrolledDeviceSigner")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            a.use_enrolled_device_signer = true;
        } else {
            a.signer_public_key = Some(
                decode_canonical_base64(obj["signerPublicKeyBase64"].as_str().unwrap()).unwrap(),
            );
            a.signer_secret_key = Some(
                decode_canonical_base64(obj["signerSecretKeyBase64"].as_str().unwrap()).unwrap(),
            );
        }
    } else {
        ORG_ID.clone_into(&mut a.organization_id);
        USER_ID.clone_into(&mut a.signer_user_id);
        a.signer_device_id = Some(format!("signing-key:{}", alice.signing_fp));
        a.signer_public_key = Some(alice.verify_key.clone());
        a.signer_secret_key = Some(alice.sign_key.clone());
    }
    a
}
